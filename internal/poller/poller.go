package poller

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"media-workstage/internal/adapter"
	"media-workstage/internal/model"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

// TaskPollerConfig holds configuration for the background task poller.
type TaskPollerConfig struct {
	DB       *gorm.DB
	Adapters map[string]adapter.ProviderAdapter
	Registry *adapter.AdapterRegistry
	AssetDir string
	// AssetRoot, when set, picks the download root per task (a project's assets
	// folder). An empty result falls back to AssetDir.
	AssetRoot         func(projectID string) (string, error)
	Limiter           *IPMLimiter
	Broadcaster       EventBroadcaster
	ImagePollInterval time.Duration
	ImageTimeout      time.Duration
	VideoPollInterval time.Duration
	VideoTimeout      time.Duration
	VideoInitialDelay time.Duration
	ImageInitialDelay time.Duration
	WorkerQueueSize   int
	// ConcurrencyWorkers is how many tasks may submit at once (default 16); any number poll.
	ConcurrencyWorkers int
}

type taskWorker struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// TaskPoller manages background task execution, polling, rate limiting, and asset persistence.
type TaskPoller struct {
	wakeups           sync.Map // task ID -> buffered wake signal for an active worker
	db                *gorm.DB
	registry          *adapter.AdapterRegistry
	assetDir          string
	assetRoot         func(projectID string) (string, error)
	limiter           *IPMLimiter
	broadcaster       EventBroadcaster
	imagePollInterval time.Duration
	imageTimeout      time.Duration
	videoPollInterval time.Duration
	videoTimeout      time.Duration
	videoInitialDelay time.Duration
	imageInitialDelay time.Duration
	// submitSlots bounds how many tasks submit at once (a synchronous image provider
	// holds its slot for minutes). Polling holds none, since a video may poll for days.
	submitSlots     chan struct{}
	taskQueue       chan string
	activeTasks     sync.Map // map[string]*taskWorker
	cancelWorkerCtx context.CancelFunc
	workerWg        sync.WaitGroup
}

// NewTaskPoller creates and initializes a new TaskPoller instance.
func NewTaskPoller(cfg TaskPollerConfig) *TaskPoller {
	imageInterval := cfg.ImagePollInterval
	if imageInterval <= 0 {
		imageInterval = 2 * time.Second
	}

	imageTimeout := cfg.ImageTimeout
	if imageTimeout <= 0 {
		imageTimeout = 60 * time.Second
	}

	videoInterval := cfg.VideoPollInterval
	if videoInterval <= 0 {
		videoInterval = 6 * time.Second
	}

	videoTimeout := cfg.VideoTimeout
	if videoTimeout <= 0 {
		// As long as Ark lets a Seedance task run (execution_expires_after): a task
		// queued for hours on the provider is still paid for, so it is still awaited.
		videoTimeout = 48 * time.Hour
	}

	imageInitDelay := cfg.ImageInitialDelay
	if imageInitDelay <= 0 {
		imageInitDelay = 500 * time.Millisecond
	}

	videoInitDelay := cfg.VideoInitialDelay
	if videoInitDelay <= 0 {
		videoInitDelay = 5 * time.Second
	}

	queueSize := cfg.WorkerQueueSize
	if queueSize <= 0 {
		queueSize = 256
	}

	concurrency := cfg.ConcurrencyWorkers
	if concurrency <= 0 {
		concurrency = 16
	}

	limiter := cfg.Limiter
	if limiter == nil {
		limiter = NewIPMLimiter(60, 60)
	}

	broadcaster := cfg.Broadcaster
	if broadcaster == nil {
		broadcaster = NewInMemoryBroadcaster()
	}

	assetDir := cfg.AssetDir
	if assetDir == "" {
		assetDir = "./assets"
	}

	var reg *adapter.AdapterRegistry
	if cfg.Registry != nil {
		reg = cfg.Registry
	} else {
		reg = adapter.NewAdapterRegistry(cfg.Adapters)
	}

	return &TaskPoller{
		db:                cfg.DB,
		registry:          reg,
		assetDir:          assetDir,
		assetRoot:         cfg.AssetRoot,
		limiter:           limiter,
		broadcaster:       broadcaster,
		imagePollInterval: imageInterval,
		imageTimeout:      imageTimeout,
		videoPollInterval: videoInterval,
		videoTimeout:      videoTimeout,
		videoInitialDelay: videoInitDelay,
		imageInitialDelay: imageInitDelay,
		submitSlots:       make(chan struct{}, concurrency),
		taskQueue:         make(chan string, queueSize),
	}
}

// Broadcaster returns the associated EventBroadcaster.
func (p *TaskPoller) Broadcaster() EventBroadcaster {
	return p.broadcaster
}

// Limiter returns the IPMLimiter.
func (p *TaskPoller) Limiter() *IPMLimiter {
	return p.limiter
}

// Registry returns the AdapterRegistry.
func (p *TaskPoller) Registry() *adapter.AdapterRegistry {
	return p.registry
}

// Start launches the background task dispatcher and starts startup recovery.
func (p *TaskPoller) Start(ctx context.Context) {
	workerCtx, cancel := context.WithCancel(ctx)
	p.cancelWorkerCtx = cancel

	p.workerWg.Add(1)
	go p.dispatchLoop(workerCtx)

	p.workerWg.Add(1)
	go p.runBillingChecks(workerCtx)

	// Startup Recovery: resume uncompleted tasks from SQLite
	p.StartRecovery(workerCtx)
}

// Stop gracefully shuts down poller workers.
func (p *TaskPoller) Stop() {
	if p.cancelWorkerCtx != nil {
		p.cancelWorkerCtx()
	}
	p.workerWg.Wait()
}

// WakeTask requests a query of the original task, not another submission.
func (p *TaskPoller) WakeTask(id string) bool {
	if raw, ok := p.wakeups.Load(id); ok {
		select {
		case raw.(chan struct{}) <- struct{}{}:
		default:
		}
		return true
	}
	return false
}

// StartRecovery scans SQLite for tasks in 'queued' or 'running' state and re-enqueues them.
func (p *TaskPoller) StartRecovery(ctx context.Context) {
	var uncompleted []model.MediaTask
	if err := p.db.Where("status IN ('queued', 'running')").Find(&uncompleted).Error; err != nil {
		log.Printf("[TaskPoller] Startup recovery query error: %v", err)
		return
	}

	for _, task := range uncompleted {
		p.Enqueue(task.ID)
	}
}

// Enqueue submits a task ID into the background processing queue.
func (p *TaskPoller) Enqueue(taskID string) {
	select {
	case p.taskQueue <- taskID:
	default:
		// Queue full fallback: launch independent goroutine
		go func() {
			p.taskQueue <- taskID
		}()
	}
}

// dispatchLoop runs each queued task on its own goroutine, so a task polling for hours
// never keeps the others waiting; submitSlots bounds how many submit at once.
func (p *TaskPoller) dispatchLoop(ctx context.Context) {
	defer p.workerWg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case taskID, ok := <-p.taskQueue:
			if !ok {
				return
			}
			p.workerWg.Go(func() { p.ProcessTask(ctx, taskID) })
		}
	}
}

// ProcessTask handles the complete lifecycle: rate-limiting -> submission -> polling -> asset download -> persistence.
func (p *TaskPoller) ProcessTask(ctx context.Context, taskID string) {
	// Guard against duplicate processing of the same task concurrently
	taskCtx, cancel := context.WithCancel(ctx)
	worker := &taskWorker{cancel: cancel, done: make(chan struct{})}
	if _, loaded := p.activeTasks.LoadOrStore(taskID, worker); loaded {
		cancel()
		return
	}
	defer func() {
		cancel()
		p.activeTasks.CompareAndDelete(taskID, worker)
		close(worker.done)
	}()

	wake := make(chan struct{}, 1)
	p.wakeups.Store(taskID, wake)
	defer p.wakeups.Delete(taskID)
	var task model.MediaTask
	if err := p.db.Preload("Assets").First(&task, "id = ?", taskID).Error; err != nil {
		log.Printf("[TaskPoller] Task %s not found in DB: %v", taskID, err)
		return
	}

	// If already in terminal state, nothing to do
	switch task.Status {
	case model.TaskStatusSucceeded, model.TaskStatusFailed, model.TaskStatusCancelled, model.TaskStatusExpired:
		return
	}

	provAdapter, ok := p.registry.GetForTask(task.Provider, task.ProviderTaskID)
	if !ok {
		reason := fmt.Sprintf("服务商 %s 未配置 API Key 或尚未接入生成，请在设置中检查", task.Provider)
		if task.DeliveryStatus == model.DeliveryPending {
			delivery := mediaDeliverySession{}
			delivery.finish(p, &task, reason)
		} else {
			p.failTask(taskCtx, &task, "UnsupportedProvider", reason)
		}
		return
	}

	isImage := task.TaskType == "image_generation"
	isLayerDecomp := false

	if isImage {
		var pMap map[string]interface{}
		_ = json.Unmarshal([]byte(task.ParamsJSON), &pMap)
		if pMap["layer_decomposition"] == true || task.TaskMode == "layer_decomp" {
			isLayerDecomp = true
		}
	}

	// A cancelled worker (shutdown, a desktop restart, or its provider deleted) leaves
	// the task as it is: startup recovery picks it up again, so nothing is failed or
	// expired just because the process is going away.

	// 1. If task is still queued, perform rate limiting & submit
	if task.Status == model.TaskStatusQueued {
		select {
		case p.submitSlots <- struct{}{}:
		case <-taskCtx.Done():
			return
		}
		providerTaskID, err := p.submit(taskCtx, provAdapter, &task, isImage, isLayerDecomp)
		<-p.submitSlots
		if err != nil {
			if taskCtx.Err() == nil {
				p.failTask(taskCtx, &task, "SubmitFailed", err.Error())
			}
			return
		}

		// The provider's task ID is stored right away, so a task the app was closed on
		// (even by a crash) is polled again on the next start instead of resubmitted.
		now := time.Now().UTC()
		task.ProviderTaskID = providerTaskID
		task.SubmittedAt = &now
		task.Status = model.TaskStatusRunning
		task.Progress = 10
		task.UpdatedAt = now
		if err := p.db.Save(&task).Error; err != nil {
			log.Printf("[TaskPoller] Error saving running task %s: %v", task.ID, err)
		}
		p.broadcaster.Broadcast("task.progress", task)
	}

	// 2. Polling loop with smart backoff and timeouts
	timeoutDuration := p.videoTimeout
	pollInterval := p.videoPollInterval
	initDelay := p.videoInitialDelay

	if isImage {
		timeoutDuration = p.imageTimeout
		pollInterval = p.imagePollInterval
		initDelay = p.imageInitialDelay
	}
	if hinter, ok := provAdapter.(adapter.PollTimeoutHinter); ok {
		if d := hinter.PollTimeout(&task); d > timeoutDuration {
			timeoutDuration = d
		}
	}
	if hinter, ok := provAdapter.(adapter.PollIntervalHinter); ok {
		if d := hinter.PollInterval(&task); d > 0 {
			pollInterval = d
		}
	}

	// The deadline counts from the submission, so a task resumed after a restart keeps
	// its original one. It is still polled at least once, to collect a result that
	// arrived while the app was closed.
	start := task.CreatedAt
	if task.SubmittedAt != nil {
		start = *task.SubmittedAt
	}
	deadline := start.Add(timeoutDuration)
	if earliest := time.Now().Add(initDelay + pollInterval); deadline.Before(earliest) {
		deadline = earliest
	}
	// A remote success starts a separate bounded window for file transfer, including on recovery.
	const deliveryWindow = 30 * time.Minute
	delivering := task.DeliveryStatus == model.DeliveryPending
	if delivering {
		if task.DeliveryStartedAt == nil {
			// Older pending records already carry the time of the saved success.
			origin := task.UpdatedAt
			if origin.IsZero() {
				origin = time.Now().UTC()
			}
			task.DeliveryStartedAt = &origin
			if err := p.db.Model(&task).UpdateColumn("delivery_started_at", origin).Error; err != nil {
				log.Printf("could not restore delivery deadline: %v", err)
				return
			}
		}
		deadline = task.DeliveryStartedAt.Add(deliveryWindow)
	}
	pollCtx, pollCancel := context.WithDeadline(taskCtx, deadline)
	defer pollCancel()

	// Initial delay before first poll
	select {
	case <-pollCtx.Done():
		if delivering && taskCtx.Err() == nil {
			new(mediaDeliverySession).finish(p, &task, "等待文件交付超时")
			return
		}
		p.handlePollEnd(taskCtx, &task, isLayerDecomp)
		return
	case <-time.After(initDelay):
	case <-wake:
	}

	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	delivery := mediaDeliverySession{}

	for {
		pollResult, err := provAdapter.PollTask(pollCtx, &task)
		if err != nil {
			// Transient network/polling error: continue and retry on next tick
			log.Printf("[TaskPoller] Poll error for task %s: %v (retrying)", task.ID, err)
		} else if pollResult != nil && pollResult.Delivery != nil {
			if !delivering {
				pollCancel()
				now := time.Now().UTC()
				task.DeliveryStartedAt = &now
				deliveryCtx, cancelDelivery := context.WithDeadline(taskCtx, now.Add(deliveryWindow))
				defer cancelDelivery() // this transition occurs once, on confirmed remote success
				pollCtx = deliveryCtx
				delivering = true
			}
			if delivery.advance(pollCtx, p, &task, pollResult, provAdapter) {
				return
			}
		} else if pollResult != nil {
			switch pollResult.Status {
			case model.TaskStatusRunning:
				billingChanged := pollResult.BillingDetailsJSON != "" && pollResult.BillingDetailsJSON != task.BillingDetailsJSON
				if pollResult.Progress > task.Progress || billingChanged {
					task.Progress = max(task.Progress, pollResult.Progress)
					if billingChanged {
						task.BillingDetailsJSON = pollResult.BillingDetailsJSON
					}
					task.UpdatedAt = time.Now().UTC()
					_ = p.db.Model(&task).Updates(map[string]interface{}{
						"progress": task.Progress, "updated_at": task.UpdatedAt,
						"billing_details_json": task.BillingDetailsJSON,
					})
					p.broadcaster.Broadcast("task.progress", task)
				}

			case model.TaskStatusFailed, model.TaskStatusCancelled, model.TaskStatusExpired:
				if task.DeliveryStatus == model.DeliveryPending {
					// A failed re-query is not evidence that an already confirmed generation failed.
					delivery.finish(p, &task, pollResult.ErrorMessage)
					return
				}
				if isLayerDecomp {
					p.limiter.FullRefundLayerDecomposition()
				}
				if pollResult.BillingDetailsJSON != "" {
					task.BillingDetailsJSON = pollResult.BillingDetailsJSON
				}
				p.finishUnsuccessfulTask(&task, pollResult.Status, pollResult.ErrorCode, pollResult.ErrorMessage)
				return

			case model.TaskStatusSucceeded:
				if p.handleSuccess(taskCtx, &task, pollResult, provAdapter, isLayerDecomp) {
					return
				}
			}
		}

		select {
		case <-pollCtx.Done():
			if taskCtx.Err() == nil && task.DeliveryStatus == model.DeliveryPending {
				delivery.finish(p, &task, "等待文件交付超时")
				return
			}
			p.handlePollEnd(taskCtx, &task, isLayerDecomp)
			return
		case <-ticker.C:
		case <-wake:
		}
	}
}

// handlePollEnd handles the poll context ending: a timeout expires the task, a
// cancelled worker leaves it running for startup recovery.
func (p *TaskPoller) handlePollEnd(taskCtx context.Context, task *model.MediaTask, isLayerDecomp bool) {
	if taskCtx.Err() != nil {
		if isLayerDecomp {
			p.limiter.FullRefundLayerDecomposition()
		}
		return
	}
	p.handleTimeout(taskCtx, task, isLayerDecomp)
}

// submit rate-limits a queued image task, then submits the task, refunding the limiter
// when the submission fails. An error while ctx is cancelled means the worker stopped.
func (p *TaskPoller) submit(ctx context.Context, provAdapter adapter.ProviderAdapter, task *model.MediaTask, isImage, isLayerDecomp bool) (string, error) {
	if isImage {
		// The wait only ends early when the worker is cancelled.
		wait := func() error { return p.limiter.Wait(ctx, 1) }
		if isLayerDecomp {
			wait = func() error { return p.limiter.PreDeductLayerDecomposition(ctx) }
		}
		if err := wait(); err != nil {
			return "", err
		}
	}

	providerTaskID, err := provAdapter.SubmitTask(ctx, task)
	if err != nil && isImage {
		if isLayerDecomp {
			p.limiter.FullRefundLayerDecomposition()
		} else {
			p.limiter.Refund(1)
		}
	}
	return providerTaskID, err
}

// assetRootFor returns the folder a task's outputs are downloaded into.
func (p *TaskPoller) assetRootFor(task *model.MediaTask) string {
	if p.assetRoot != nil {
		if root, err := p.assetRoot(task.ProjectID); err == nil && root != "" {
			return root
		}
	}
	return p.assetDir
}

// handleSuccess downloads a succeeded task's assets and settles it. It reports false when
// the task stays running instead: a download failed and the adapter asks for the task to
// be queried again for fresh links (adapter.DeliveryRetrier).
func (p *TaskPoller) handleSuccess(ctx context.Context, task *model.MediaTask, res *adapter.PollResult, provAdapter adapter.ProviderAdapter, isLayerDecomp bool) bool {
	now := time.Now().UTC()
	var downloadedAssets []model.TaskAsset
	actualLayersCount := 0
	downloadedCount := 0
	var firstDownloadErr error

	// Download each asset to local disk
	for _, asset := range res.Assets {
		if asset.Kind == "image_layer" {
			actualLayersCount++
		}

		targetLocalPath := filepath.Join(p.assetRootFor(task), asset.LocalPath)
		if err := provAdapter.DownloadAsset(ctx, asset.RemoteURL, targetLocalPath); err != nil {
			log.Printf("[TaskPoller] Failed to download asset %s to %s: %v", asset.RemoteURL, targetLocalPath, err)
			if firstDownloadErr == nil {
				firstDownloadErr = err
			}
		} else {
			downloadedCount++
			if renamed := adapter.RenameSniffedModel(targetLocalPath); renamed != targetLocalPath {
				ext := filepath.Ext(renamed)
				asset.LocalPath = strings.TrimSuffix(asset.LocalPath, filepath.Ext(asset.LocalPath)) + ext
				asset.Name = strings.TrimPrefix(ext, ".")
				targetLocalPath = renamed
			}
		}

		fileSize := int64(0)
		if stat, err := os.Stat(targetLocalPath); err == nil {
			fileSize = stat.Size()
		}

		taskAsset := model.TaskAsset{
			ID:              uuid.New().String(),
			TaskID:          task.ID,
			AssetIndex:      asset.AssetIndex,
			Kind:            asset.Kind,
			Name:            asset.Name,
			Description:     asset.Description,
			ZIndex:          asset.ZIndex,
			BoundingBoxJSON: asset.BoundingBoxJSON,
			RemoteURL:       asset.RemoteURL,
			LocalPath:       asset.LocalPath,
			FileSizeBytes:   fileSize,
			DownloadedAt:    &now,
		}

		downloadedAssets = append(downloadedAssets, taskAsset)
	}

	// Downloads cut off by a shutdown are retried: the task stays running and is polled
	// again after the restart.
	if ctx.Err() != nil && downloadedCount < len(res.Assets) {
		return true
	}
	if downloadedCount < len(res.Assets) {
		if retrier, ok := provAdapter.(adapter.DeliveryRetrier); ok && retrier.RetryDelivery(task) {
			log.Printf("[TaskPoller] %d of %d downloads failed for task %s; querying it again for fresh links", len(res.Assets)-downloadedCount, len(res.Assets), task.ID)
			return false
		}
	}

	// Refund unused IPM tokens for layer decomposition
	if isLayerDecomp {
		p.limiter.RefundLayerDecomposition(actualLayersCount)
	}

	// A "success" with no file on disk would leave the card blank; report why instead.
	if len(res.Assets) > 0 && downloadedCount == 0 {
		p.failTask(ctx, task, "DownloadFailed", fmt.Sprintf("生成成功，但结果文件下载失败：%v", firstDownloadErr))
		return true
	}

	for i := range downloadedAssets {
		if err := p.db.Create(&downloadedAssets[i]).Error; err != nil {
			log.Printf("[TaskPoller] Error saving task_asset for task %s: %v", task.ID, err)
		}
	}

	task.Assets = downloadedAssets
	p.finishSuccessfulTask(task, res)
	return true
}

func (p *TaskPoller) finishSuccessfulTask(task *model.MediaTask, res *adapter.PollResult) {
	now := time.Now().UTC()
	task.Status = model.TaskStatusSucceeded
	task.Progress = 100
	if task.CompletedAt == nil {
		task.CompletedAt = &now
		task.OutputDurationSec = res.OutputDurationSec
		task.UsageTokens = res.UsageTokens
	}
	task.BillingDetailsJSON = res.BillingDetailsJSON
	task.ResultActions = res.ResultActions
	if res.Text != "" || task.ResultText == "" {
		task.ResultText = res.Text
	}
	task.ResultVersion = res.ResultVersion
	task.Contents = res.Contents
	task.UpdatedAt = now
	if err := p.db.Omit("Assets").Save(task).Error; err != nil {
		log.Printf("[TaskPoller] Error updating succeeded task %s: %v", task.ID, err)
	}

	p.broadcaster.Broadcast("task.succeeded", task)
}

func (p *TaskPoller) failTask(_ context.Context, task *model.MediaTask, errCode, errMsg string) {
	p.finishUnsuccessfulTask(task, model.TaskStatusFailed, errCode, errMsg)
}

// The existing SSE event carries all unsuccessful terminal states; status is authoritative.
func (p *TaskPoller) finishUnsuccessfulTask(task *model.MediaTask, status, errCode, errMsg string) {
	now := time.Now().UTC()
	task.Status = status
	task.ErrorCode = errCode
	task.ErrorMessage = errMsg
	task.CompletedAt = &now
	task.UpdatedAt = now

	_ = p.db.Save(task)
	p.broadcaster.Broadcast("task.failed", task)
}

// FailProviderTasks fails every queued or running task of a provider that no longer
// exists (e.g. a deleted custom provider), so cards stop waiting on work no adapter
// can finish. It returns how many tasks it failed.
func (p *TaskPoller) FailProviderTasks(provider, errCode, errMsg string) int {
	var tasks []model.MediaTask
	if err := p.db.Where("provider = ? AND status IN ?", provider,
		[]string{model.TaskStatusQueued, model.TaskStatusRunning}).Find(&tasks).Error; err != nil {
		return 0
	}
	failed := 0
	for _, row := range tasks {
		if raw, ok := p.activeTasks.Load(row.ID); ok {
			worker := raw.(*taskWorker)
			worker.cancel()
			<-worker.done
		}
		// The worker may have persisted the upstream success or another receipt since the scan.
		var task model.MediaTask
		if p.db.Preload("Assets").Where("status IN ?", []string{model.TaskStatusQueued, model.TaskStatusRunning}).First(&task, "id = ?", row.ID).Error != nil {
			continue
		}
		if task.DeliveryStatus == model.DeliveryPending {
			new(mediaDeliverySession).finish(p, &task, errMsg)
			continue
		}
		p.failTask(context.Background(), &task, errCode, errMsg)
		failed++
	}
	return failed
}

func (p *TaskPoller) handleTimeout(ctx context.Context, task *model.MediaTask, isLayerDecomp bool) {
	if isLayerDecomp {
		p.limiter.FullRefundLayerDecomposition()
	}
	now := time.Now().UTC()
	task.Status = model.TaskStatusExpired
	task.ErrorCode = "TaskTimeout"
	task.ErrorMessage = "Task execution timed out"
	task.CompletedAt = &now
	task.UpdatedAt = now

	_ = p.db.Save(task)
	p.broadcaster.Broadcast("task.failed", task)
}
