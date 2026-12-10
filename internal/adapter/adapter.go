package adapter

import (
	"context"
	"net/http"
	"strings"
	"time"

	"media-workstage/internal/model"
)

// PollResult represents normalized provider polling output.
type PollResult struct {
	Status             string
	Progress           int
	ResultURL          string
	OutputDurationSec  float64
	UsageTokens        int
	BillingDetailsJSON string
	ErrorCode          string
	ErrorMessage       string
	Assets             []model.TaskAsset
	// Delivery accompanies a confirmed upstream success, even if files are not ready.
	Delivery *MediaDelivery
	// ResultActions are the follow-ups the provider offers on this result.
	ResultActions []model.ResultAction
	// Text is a text result (e.g. Midjourney Describe); such a task may have no assets.
	Text          string
	ResultVersion int
	Contents      []model.MediaContent
}

// MediaDelivery describes the complete set of relevant remote artifacts. Assets in
// PollResult are only the currently downloadable subset; the rest may already be local.
type MediaDelivery struct {
	Layers   map[int]model.TaskAsset // Authoritative metadata updates independent of URL availability.
	Expected int
	Invalid  bool // the returned structure does not satisfy the requested output contract
	TextOnly bool // a finished, valid text-only candidate need not contain files
	Pending  bool
	Message  string
}

// ProviderAdapter defines the abstraction seam for AI media generation services.
type ProviderAdapter interface {
	ProviderName() string
	SubmitTask(ctx context.Context, task *model.MediaTask) (providerTaskID string, err error)
	PollTask(ctx context.Context, task *model.MediaTask) (*PollResult, error)
	DownloadAsset(ctx context.Context, remoteURL string, targetLocalPath string) error
}

// ProviderConfigInfo exposes safe, masked configuration metadata to clients.
type ProviderConfigInfo struct {
	ProviderName string            `json:"provider"`
	BaseURL      string            `json:"base_url"`
	IsConfigured bool              `json:"is_configured"`
	MaskedKey    string            `json:"masked_key"`
	Extra        map[string]string `json:"extra,omitempty"`
}

// ConfigurableAdapter enables dynamic querying and runtime hot-reloading of provider credentials.
type ConfigurableAdapter interface {
	ProviderAdapter
	GetConfig() ProviderConfigInfo
	UpdateConfig(baseURL string, apiKey string, extra map[string]string) error
}

// PollTimeoutHinter lets an adapter extend the poller's default timeout for slow providers;
// a hint shorter than the default is ignored.
type PollTimeoutHinter interface {
	PollTimeout(task *model.MediaTask) time.Duration
}

// PollIntervalHinter lets an adapter set how often a task is polled, where the provider
// advises a pace of its own; zero keeps the poller's default.
type PollIntervalHinter interface {
	PollInterval(task *model.MediaTask) time.Duration
}

// DeliveryRetrier is for providers whose result links can expire or be briefly
// unreadable while querying the task again returns fresh ones. When a succeeded task's
// downloads fail, the poller asks RetryDelivery: true keeps the task running and polls
// it again (the adapter paces that), false settles it with the files it got.
type DeliveryRetrier interface {
	RetryDelivery(task *model.MediaTask) bool
}

// downloadTimeout bounds one result download, far above the API calls' timeouts: a
// long 1080p video runs to hundreds of MB, which takes minutes over a slow link.
const downloadTimeout = 30 * time.Minute

// downloadClient is client with room for a large download, on the same transport.
func downloadClient(client *http.Client) *http.Client {
	if client.Timeout == 0 || client.Timeout >= downloadTimeout {
		return client
	}
	c := *client
	c.Timeout = downloadTimeout
	return &c
}

// ChannelConfig is the credential set shared by the image channel adapters.
type ChannelConfig struct {
	// ProviderID names the Provider this adapter serves; empty means the protocol's preset ID.
	ProviderID  string
	BaseURL     string
	APIKey      string
	HTTPClient  *http.Client
	CallbackURL string
}

// NewProviderAdapter builds the live adapter for a Provider from its Protocol, or reports
// false for protocols that only store configuration (no generation support yet).
func NewProviderAdapter(protocol model.Protocol, providerID, baseURL, apiKey string, extra map[string]string) (ProviderAdapter, bool) {
	cfg := ChannelConfig{ProviderID: providerID, BaseURL: baseURL, APIKey: apiKey}
	switch protocol {
	case model.ProtocolArk:
		return NewArkAdapter(ArkConfig{BaseURL: baseURL, APIKey: apiKey}), true
	case model.ProtocolMiniMax:
		return NewMiniMaxAdapter(MiniMaxConfig{BaseURL: baseURL, APIKey: apiKey, GroupID: extra["group_id"]}), true
	case model.ProtocolOpenAICompatible:
		return NewOpenAIImageAdapter(cfg), true
	case model.ProtocolGemini:
		return NewGeminiImageAdapter(cfg), true
	case model.ProtocolAPIMart:
		return NewAPIMartAdapter(cfg), true
	case model.ProtocolMidjourney:
		return NewMidjourneyAdapter(cfg), true
	case model.ProtocolHeighliner:
		cfg.CallbackURL = extra["callback_url"]
		return NewHeighlinerAdapter(cfg), true
	case model.ProtocolKling:
		return NewKlingAdapter(cfg), true
	case model.ProtocolLink42:
		return NewLink42Adapter(cfg), true
	}
	return nil, false
}

// MaskSecret safely masks sensitive API keys, showing only prefix and suffix.
func MaskSecret(secret string) string {
	s := strings.TrimSpace(secret)
	if s == "" {
		return ""
	}
	if len(s) <= 8 {
		return "********"
	}
	return s[:4] + "****" + s[len(s)-4:]
}
