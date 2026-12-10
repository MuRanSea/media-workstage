package adapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"media-workstage/internal/model"
)

// LINK42 families are the model-definition groups ADR 0013 names. Anything else
// that is still bound runs with a prompt only.

const (
	link42VideoV1   = "v1"
	link42VideoV20  = "v20"
	link42VideoFast = "fast"
	link42VideoMini = "mini"
	link42VideoV25  = "v25"

	link42ImagePro    = "pro"
	link42Image55     = "v55"
	link42ImageLite   = "lite"
	link42Image45     = "v45"
	link42Image40     = "v40"
	link42ImagePrompt = "prompt"
)

// Link42VideoFamily reports which Seedance generation a catalog id belongs to.
// The empty string means the id is not a known Seedance family.
func Link42VideoFamily(modelID string) string {
	s := strings.ToLower(modelID)
	if !strings.Contains(s, "seedance") {
		return ""
	}
	switch {
	case strings.Contains(s, "seedance-1"):
		return link42VideoV1
	case strings.Contains(s, "2-5"), strings.Contains(s, "2.5"):
		return link42VideoV25
	case strings.Contains(s, "fast"):
		return link42VideoFast
	case strings.Contains(s, "mini"):
		return link42VideoMini
	case strings.Contains(s, "seedance-2"):
		return link42VideoV20
	default:
		return ""
	}
}

// Link42ImageFamily reports which Seedream generation a catalog id belongs to.
// "prompt" is an image model this protocol runs with a prompt only.
func Link42ImageFamily(modelID string) string {
	s := strings.ToLower(modelID)
	switch {
	case strings.Contains(s, "5-5"), strings.Contains(s, "5.5"):
		return link42Image55
	case strings.Contains(s, "lite"):
		return link42ImageLite
	case strings.Contains(s, "4-5"), strings.Contains(s, "4.5"):
		return link42Image45
	case strings.Contains(s, "4-0"), strings.Contains(s, "4.0"):
		return link42Image40
	case strings.Contains(s, "seedream") && (strings.Contains(s, "pro") || strings.Contains(s, "5-0") || strings.Contains(s, "5.0")):
		return link42ImagePro
	case strings.Contains(s, "seedream"):
		return link42ImagePrompt
	default:
		return ""
	}
}

// Link42ModelType classifies a catalog id as image or video.
// The empty string means the caller should use its generic classifier.
func Link42ModelType(modelID string) string {
	if Link42VideoFamily(modelID) != "" || strings.Contains(strings.ToLower(modelID), "seedance") {
		return "video"
	}
	if Link42ImageFamily(modelID) != "" {
		return "image"
	}
	return ""
}

// Link42SupportsAudio reports whether the video family documents generate_audio.
func Link42SupportsAudio(modelID string) bool {
	switch Link42VideoFamily(modelID) {
	case link42VideoV20, link42VideoFast, link42VideoMini, link42VideoV25:
		return true
	case link42VideoV1:
		s := strings.ToLower(modelID)
		return strings.Contains(s, "1-5") || strings.Contains(s, "1.5")
	default:
		return false
	}
}

// Link42Adapter speaks LINK42's Images and Videos APIs. Text stays in package llm.
type Link42Adapter struct {
	channelImageBase
}

// NewLink42Adapter builds an adapter for one LINK42 provider. Base URL is the site root.
func NewLink42Adapter(cfg ChannelConfig) *Link42Adapter {
	name := cfg.ProviderID
	if name == "" {
		name = "link42"
	}
	a := &Link42Adapter{channelImageBase: newChannelImageBase(name, "https://www.link42.ai", cfg)}
	if cfg.HTTPClient == nil {
		a.client = &http.Client{Timeout: 30 * time.Minute}
	}
	return a
}

func (a *Link42Adapter) PollTimeout(task *model.MediaTask) time.Duration {
	if task.TaskType == "image_generation" {
		return 2 * time.Hour
	}
	return 0
}

func (a *Link42Adapter) PollInterval(_ *model.MediaTask) time.Duration {
	return 4 * time.Second
}

func (a *Link42Adapter) RetryDelivery(_ *model.MediaTask) bool { return true }

func (a *Link42Adapter) SubmitTask(ctx context.Context, task *model.MediaTask) (string, error) {
	switch task.TaskType {
	case "image_generation":
		return a.submitImage(ctx, task)
	case "video_generation":
		return a.submitVideo(ctx, task)
	default:
		return "", fmt.Errorf("LINK42 不支持 %s", task.TaskType)
	}
}

func (a *Link42Adapter) PollTask(ctx context.Context, task *model.MediaTask) (*PollResult, error) {
	switch task.TaskType {
	case "image_generation":
		return a.pollImage(ctx, task)
	case "video_generation":
		return a.pollVideo(ctx, task)
	default:
		return nil, fmt.Errorf("LINK42 不支持 %s", task.TaskType)
	}
}

type link42TaskParams struct {
	Resolution     string                `json:"resolution"`
	Duration       int                   `json:"duration"`
	Ratio          string                `json:"ratio"`
	GenerateAudio  *bool                 `json:"generate_audio"`
	Watermark      *bool                 `json:"watermark"`
	OutputFormat   string                `json:"output_format"`
	Size           string                `json:"size"`
	N              int                   `json:"n"`
	ResponseFormat string                `json:"response_format"`
	Background     string                `json:"background"`
	Sequential     string                `json:"sequential_image_generation"`
	LayerDecomp    *bool                 `json:"layer_decomposition"`
	Refs           []model.ReferenceItem `json:"reference_assets"`
}

func parseLink42Params(raw string) link42TaskParams {
	var p link42TaskParams
	_ = json.Unmarshal([]byte(raw), &p)
	return p
}

func (a *Link42Adapter) submitImage(ctx context.Context, task *model.MediaTask) (string, error) {
	p := parseLink42Params(task.ParamsJSON)
	body := map[string]any{"model": task.Model, "prompt": task.Prompt}
	if p.Size != "" {
		body["size"] = p.Size
	}
	if p.N > 0 {
		body["n"] = p.N
	}
	if p.ResponseFormat != "" {
		body["response_format"] = p.ResponseFormat
	}
	if p.Background != "" {
		body["background"] = p.Background
	}
	if p.OutputFormat != "" {
		body["output_format"] = p.OutputFormat
	}
	if p.Sequential != "" {
		body["sequential_image_generation"] = p.Sequential
	}
	if p.LayerDecomp != nil && *p.LayerDecomp {
		body["layer_decomposition"] = true
	}
	if p.Watermark != nil && *p.Watermark {
		body["watermark"] = true
	}
	urls, err := a.refURLs(ctx, p.Refs)
	if err != nil {
		return "", err
	}
	if len(urls) == 1 {
		body["image"] = urls[0]
	} else if len(urls) > 1 {
		body["image"] = urls
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := a.postJSON(ctx, "/v1/images/generations/async", task.ID, body, &created); err != nil {
		return "", err
	}
	if created.ID == "" {
		return "", fmt.Errorf("LINK42 生图没有返回任务 ID")
	}
	return created.ID, nil
}

func (a *Link42Adapter) submitVideo(ctx context.Context, task *model.MediaTask) (string, error) {
	p := parseLink42Params(task.ParamsJSON)
	family := Link42VideoFamily(task.Model)
	refs, err := a.resolvedRefs(ctx, p.Refs)
	if err != nil {
		return "", err
	}
	if family == "" {
		if len(refs) > 0 || p.Resolution != "" || p.Duration != 0 || p.Ratio != "" {
			return "", fmt.Errorf("模型 %s 只接受提示词", task.Model)
		}
	}
	content, err := link42VideoContent(task.Model, task.Prompt, task.TaskMode, p, refs)
	if err != nil {
		return "", err
	}
	body := map[string]any{"model": task.Model, "content": content}
	if family != "" && family != link42VideoV1 {
		mode := link42APIMode(task.TaskMode)
		if mode != "" {
			body["mode"] = mode
		}
		duration, ratio := link42VideoScalars(family, task.TaskMode, p)
		if duration != 0 {
			body["duration"] = duration
		}
		if ratio != "" {
			body["ratio"] = ratio
		}
		if p.Resolution != "" {
			body["resolution"] = p.Resolution
		}
	}
	if p.GenerateAudio != nil {
		body["generate_audio"] = *p.GenerateAudio
	}
	if p.Watermark != nil && *p.Watermark {
		body["watermark"] = true
	}
	if p.OutputFormat != "" {
		body["output_format"] = p.OutputFormat
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := a.postJSON(ctx, "/v1/videos", task.ID, body, &created); err != nil {
		return "", err
	}
	if created.ID == "" {
		return "", fmt.Errorf("LINK42 视频没有返回任务 ID")
	}
	return created.ID, nil
}

func link42APIMode(taskMode string) string {
	switch taskMode {
	case "link42_reference":
		return "omni_reference"
	case "link42_edit":
		return "omni_edit"
	case "link42_extend":
		return "omni_extend"
	default:
		return ""
	}
}

func link42VideoScalars(family, taskMode string, p link42TaskParams) (duration int, ratio string) {
	duration, ratio = p.Duration, p.Ratio
	if family == link42VideoV25 && taskMode == "link42_frames" {
		ratio = "adaptive"
	}
	if family == link42VideoV25 && taskMode == "link42_edit" {
		duration, ratio = -1, "adaptive"
	}
	return duration, ratio
}

type link42Ref struct {
	Role string
	URL  string
}

func link42VideoContent(modelID, prompt, taskMode string, p link42TaskParams, refs []link42Ref) ([]any, error) {
	family := Link42VideoFamily(modelID)
	images, videos := splitLink42Refs(refs)
	if family == link42VideoV1 {
		if len(videos) > 0 || len(audioRefs(refs)) > 0 {
			return nil, fmt.Errorf("Seedance 1.x 不接受参考视频或音频")
		}
		if len(images) > 2 {
			return nil, fmt.Errorf("Seedance 1.x 最多 2 张图片，当前 %d 张", len(images))
		}
		text := link42V1Prompt(prompt, p.Resolution, p.Duration)
		content := []any{map[string]any{"type": "text", "text": text}}
		for _, img := range images {
			content = append(content, map[string]any{"type": "image_url", "image_url": map[string]string{"url": img}})
		}
		return content, nil
	}
	if family == "" {
		return []any{map[string]any{"type": "text", "text": prompt}}, nil
	}
	switch taskMode {
	case "link42_frames", "":
		if len(videos) > 0 || len(audioRefs(refs)) > 0 {
			return nil, fmt.Errorf("文生/首尾帧不能带参考视频或音频")
		}
		if len(images) > 2 {
			return nil, fmt.Errorf("首尾帧最多 2 张图，当前 %d 张", len(images))
		}
		content := []any{map[string]any{"type": "text", "text": prompt}}
		for i, img := range images {
			role := "first_frame"
			if i == 1 {
				role = "last_frame"
			}
			content = append(content, map[string]any{
				"type": "image_url", "role": role, "image_url": map[string]string{"url": img},
			})
		}
		return content, nil
	case "link42_reference":
		if len(videos) == 0 && len(images) == 0 && len(audioRefs(refs)) == 0 {
			return nil, fmt.Errorf("参考创作至少需要一段参考素材")
		}
		return link42ReferenceContent(prompt, images, videos, audioRefs(refs))
	case "link42_edit", "link42_extend":
		if len(videos) == 0 {
			return nil, fmt.Errorf("这个视频方式至少需要一段参考视频")
		}
		return link42ReferenceContent(prompt, images, videos, audioRefs(refs))
	default:
		return nil, fmt.Errorf("未知的视频方式 %s", taskMode)
	}
}

func link42ReferenceContent(prompt string, images, videos, audios []string) ([]any, error) {
	const maxImages, maxVideos, maxAudio = 50, 10, 10
	if len(images) > maxImages || len(videos) > maxVideos || len(audios) > maxAudio {
		return nil, fmt.Errorf("参考素材超过平台上限")
	}
	content := []any{map[string]any{"type": "text", "text": prompt}}
	for _, img := range images {
		content = append(content, map[string]any{
			"type": "image_url", "role": "reference_image", "image_url": map[string]string{"url": img},
		})
	}
	for _, v := range videos {
		content = append(content, map[string]any{
			"type": "video_url", "role": "reference_video", "video_url": map[string]string{"url": v},
		})
	}
	for _, a := range audios {
		content = append(content, map[string]any{
			"type": "audio_url", "role": "reference_audio", "audio_url": map[string]string{"url": a},
		})
	}
	return content, nil
}

func splitLink42Refs(refs []link42Ref) (images, videos []string) {
	for _, ref := range refs {
		if ref.Role == "reference_video" || ref.Role == "video" || ref.Role == "reference_audio" || ref.Role == "audio" {
			if ref.Role == "reference_audio" || ref.Role == "audio" {
				continue
			}
			videos = append(videos, ref.URL)
			continue
		}
		images = append(images, ref.URL)
	}
	return images, videos
}

func audioRefs(refs []link42Ref) []string {
	var out []string
	for _, ref := range refs {
		if ref.Role == "reference_audio" || ref.Role == "audio" {
			out = append(out, ref.URL)
		}
	}
	return out
}

func link42V1Prompt(prompt, resolution string, duration int) string {
	if resolution != "" && !strings.Contains(prompt, "--resolution") {
		prompt += " --resolution " + resolution
	}
	if duration > 0 && !strings.Contains(prompt, "--duration") {
		prompt += " --duration " + strconv.Itoa(duration)
	}
	return strings.TrimSpace(prompt)
}

func (a *Link42Adapter) pollImage(ctx context.Context, task *model.MediaTask) (*PollResult, error) {
	var body struct {
		Status string `json:"status"`
		Error  struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Result struct {
			Data []struct {
				URL     string `json:"url"`
				B64JSON string `json:"b64_json"`
			} `json:"data"`
		} `json:"result"`
	}
	if err := a.getJSON(ctx, "/v1/images/tasks/"+task.ProviderTaskID, &body); err != nil {
		return nil, err
	}
	switch body.Status {
	case "queued", "running":
		return &PollResult{Status: model.TaskStatusRunning, Progress: 30}, nil
	case "failed":
		msg := body.Error.Message
		if msg == "" {
			msg = "生图失败"
		}
		return &PollResult{Status: model.TaskStatusFailed, ErrorCode: body.Error.Code, ErrorMessage: msg}, nil
	case "succeeded":
		if len(body.Result.Data) == 0 {
			return &PollResult{Status: model.TaskStatusRunning, Progress: 70}, nil
		}
		assets := make([]model.TaskAsset, 0, len(body.Result.Data))
		for i, item := range body.Result.Data {
			remote := item.URL
			if remote == "" && item.B64JSON != "" {
				raw, err := base64.StdEncoding.DecodeString(item.B64JSON)
				if err != nil {
					return &PollResult{Status: model.TaskStatusFailed, ErrorMessage: "图片数据无法解码"}, nil
				}
				remote = fmt.Sprintf("inline://%s/%d", task.ProviderTaskID, i)
				a.blobs.Store(remote, raw)
			}
			if remote == "" {
				continue
			}
			assets = append(assets, imageAsset(task.ID, i, remote, "png"))
		}
		if len(assets) == 0 {
			return &PollResult{Status: model.TaskStatusRunning, Progress: 70}, nil
		}
		return &PollResult{Status: model.TaskStatusSucceeded, Progress: 100, ResultURL: assets[0].RemoteURL, Assets: assets}, nil
	default:
		return &PollResult{Status: model.TaskStatusRunning, Progress: 20}, nil
	}
}

func (a *Link42Adapter) pollVideo(ctx context.Context, task *model.MediaTask) (*PollResult, error) {
	var body struct {
		Status        string `json:"status"`
		StorageStatus string `json:"storage_status"`
		StoredURL     string `json:"stored_url"`
		ProviderURL   string `json:"provider_url"`
		Error         struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := a.getJSON(ctx, "/v1/videos/"+task.ProviderTaskID, &body); err != nil {
		return nil, err
	}
	switch body.Status {
	case "local_queued", "unknown", "queued", "running":
		return &PollResult{Status: model.TaskStatusRunning, Progress: 40}, nil
	case "failed":
		msg := body.Error.Message
		if msg == "" {
			msg = "视频生成失败"
		}
		return &PollResult{Status: model.TaskStatusFailed, ErrorCode: body.Error.Code, ErrorMessage: msg}, nil
	case "cancelled":
		return &PollResult{Status: model.TaskStatusCancelled, ErrorMessage: "任务已取消"}, nil
	case "timeout":
		return &PollResult{Status: model.TaskStatusExpired, ErrorMessage: "任务超时"}, nil
	case "succeeded":
		switch body.StorageStatus {
		case "ready":
			if body.StoredURL == "" {
				return &PollResult{Status: model.TaskStatusRunning, Progress: 80}, nil
			}
			asset := videoAsset(task.ID, 0, body.StoredURL)
			return &PollResult{Status: model.TaskStatusSucceeded, Progress: 100, ResultURL: body.StoredURL, Assets: []model.TaskAsset{asset}}, nil
		case "failed":
			if body.ProviderURL == "" {
				return &PollResult{Status: model.TaskStatusFailed, ErrorMessage: "平台转存失败，且没有供应商地址"}, nil
			}
			asset := videoAsset(task.ID, 0, body.ProviderURL)
			return &PollResult{Status: model.TaskStatusSucceeded, Progress: 100, ResultURL: body.ProviderURL, Assets: []model.TaskAsset{asset}}, nil
		default:
			return &PollResult{Status: model.TaskStatusRunning, Progress: 80}, nil
		}
	default:
		return &PollResult{Status: model.TaskStatusRunning, Progress: 20}, nil
	}
}

func (a *Link42Adapter) resolvedRefs(ctx context.Context, refs []model.ReferenceItem) ([]link42Ref, error) {
	out := make([]link42Ref, 0, len(refs))
	for _, ref := range refs {
		url, err := a.refURL(ctx, ref)
		if err != nil {
			return nil, err
		}
		role := ref.Role
		if ref.Type == "video" && role == "" {
			role = "reference_video"
		}
		out = append(out, link42Ref{Role: role, URL: url})
	}
	return out, nil
}

func (a *Link42Adapter) refURLs(ctx context.Context, refs []model.ReferenceItem) ([]string, error) {
	urls := make([]string, 0, len(refs))
	for _, ref := range refs {
		url, err := a.refURL(ctx, ref)
		if err != nil {
			return nil, err
		}
		urls = append(urls, url)
	}
	return urls, nil
}

func (a *Link42Adapter) refURL(ctx context.Context, ref model.ReferenceItem) (string, error) {
	if strings.HasPrefix(ref.URL, "asset://") || strings.HasPrefix(ref.URL, "https://") || strings.HasPrefix(ref.URL, "http://") {
		return ref.URL, nil
	}
	if ref.LocalPath == "" {
		label := ref.Label
		if label == "" {
			label = ref.CardID
		}
		return "", fmt.Errorf("参考「%s」没有文件", label)
	}
	kind := "image"
	switch {
	case ref.Role == "reference_video" || ref.Type == "video":
		kind = "video"
	case ref.Role == "reference_audio" || ref.Type == "audio":
		kind = "audio"
	}
	return a.UploadFile(ctx, ref.LocalPath, kind)
}

// UploadFile reserves a LINK42 asset, PUTs the file without the API key, and waits
// until the original is saved. It returns asset://<id>. Review is not waited on.
func (a *Link42Adapter) UploadFile(ctx context.Context, path, kind string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("读取参考文件失败: %w", err)
	}
	limit := 100 << 20
	if kind == "video" {
		limit = 200 << 20
	}
	if kind == "audio" {
		limit = 20 << 20
	}
	if len(data) > limit {
		return "", fmt.Errorf("参考文件超过 %d MiB", limit>>20)
	}
	contentType := link42ContentType(path, kind)
	name := filepath.Base(path)
	sum := sha256.Sum256(data)
	key := "mw-" + hex.EncodeToString(sum[:16])
	var reserved struct {
		UploadID string `json:"upload_id"`
		Upload   struct {
			URL     string            `json:"url"`
			Headers map[string]string `json:"headers"`
		} `json:"upload"`
		Asset struct {
			ID           any    `json:"id"`
			Reference    string `json:"reference"`
			UploadStatus string `json:"upload_status"`
		} `json:"asset"`
		Reference string `json:"reference"`
	}
	body := map[string]any{
		"name": name, "type": kind, "content_type": contentType, "size_bytes": len(data),
	}
	if err := a.postJSON(ctx, "/v1/assets", key, body, &reserved); err != nil {
		return "", err
	}
	if reserved.Upload.URL == "" || reserved.UploadID == "" {
		return "", fmt.Errorf("LINK42 没有返回上传地址")
	}
	if err := a.putFile(ctx, reserved.Upload.URL, reserved.Upload.Headers, contentType, data); err != nil {
		return "", err
	}
	var done struct {
		UploadStatus string `json:"upload_status"`
		Reference    string `json:"reference"`
		Asset        struct {
			ID           any    `json:"id"`
			Reference    string `json:"reference"`
			UploadStatus string `json:"upload_status"`
		} `json:"asset"`
	}
	if err := a.postJSON(ctx, "/v1/assets/uploads/"+reserved.UploadID+"/complete", key+":complete", map[string]any{}, &done); err != nil {
		return "", err
	}
	ref := link42First(done.Reference, done.Asset.Reference, reserved.Reference, reserved.Asset.Reference)
	id := link42JSONID(done.Asset.ID)
	if id == "" {
		id = link42JSONID(reserved.Asset.ID)
	}
	if ref == "" && id != "" {
		ref = "asset://" + id
	}
	if ref == "" {
		return "", fmt.Errorf("LINK42 没有返回素材引用")
	}
	status := link42First(done.UploadStatus, done.Asset.UploadStatus, reserved.Asset.UploadStatus)
	if status == "active" || status == "" {
		if status == "" && id != "" {
			if err := a.waitUpload(ctx, id); err != nil {
				return "", err
			}
		}
		return ref, nil
	}
	if id == "" {
		return "", fmt.Errorf("素材尚未保存")
	}
	if err := a.waitUpload(ctx, id); err != nil {
		return "", err
	}
	return ref, nil
}

func (a *Link42Adapter) waitUpload(ctx context.Context, id string) error {
	deadline := time.Now().Add(45 * time.Second)
	for {
		var view struct {
			UploadStatus string `json:"upload_status"`
			Status       string `json:"status"`
		}
		if err := a.getJSON(ctx, "/v1/assets/"+id, &view); err != nil {
			return err
		}
		if view.UploadStatus == "active" {
			return nil
		}
		if view.UploadStatus == "failed" || view.Status == "failed" {
			return fmt.Errorf("素材保存失败")
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("素材保存超时")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

func (a *Link42Adapter) postJSON(ctx context.Context, path, idempotency string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	base, key := a.credentials()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+key)
	if idempotency != "" {
		req.Header.Set("Idempotency-Key", idempotency)
	}
	return a.doJSON(req, out)
}

func (a *Link42Adapter) getJSON(ctx context.Context, path string, out any) error {
	base, key := a.credentials()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(base, "/")+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	return a.doJSON(req, out)
}

func (a *Link42Adapter) putFile(ctx context.Context, target string, headers map[string]string, contentType string, data []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, bytes.NewReader(data))
	if err != nil {
		return err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", contentType)
	}
	if req.Header.Get("Authorization") != "" {
		req.Header.Del("Authorization")
	}
	resp, err := a.client.Do(req)
	if err != nil {
		return fmt.Errorf("上传素材失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("上传素材失败 (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

func link42ContentType(path, kind string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".mp4":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".ogg":
		return "audio/ogg"
	default:
		if kind == "video" {
			return "video/mp4"
		}
		if kind == "audio" {
			return "audio/mpeg"
		}
		return "application/octet-stream"
	}
}

func link42JSONID(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case float64:
		return strconv.FormatInt(int64(t), 10)
	case json.Number:
		return t.String()
	default:
		return fmt.Sprint(t)
	}
}

func link42First(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
