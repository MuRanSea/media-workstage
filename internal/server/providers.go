package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"media-workstage/internal/adapter"
	"media-workstage/internal/llm"
	"media-workstage/internal/model"
)

// boundModel is a model ID a provider offers, tagged by what it generates.
type boundModel struct {
	ID   string `json:"id"`
	Type string `json:"type"` // image | video | 3d | chat | audio | other
	// Capability is the model's capability descriptor from a Heighliner gateway's media
	// catalog. Catalog listings carry it, and it is saved per provider under
	// "<id>_capabilities" when the catalog is fetched, never with the binding itself.
	Capability    json.RawMessage `json:"capability,omitempty"`
	TextCatalog   []llm.Route     `json:"text_catalog,omitempty"`
	TextOverrides llm.Overrides   `json:"text_overrides,omitempty"`
}

func img(id string) boundModel  { return boundModel{ID: id, Type: "image"} }
func vid(id string) boundModel  { return boundModel{ID: id, Type: "video"} }
func chat(id string) boundModel { return boundModel{ID: id, Type: "chat"} }

// protocolSpec is what a Protocol contributes to every Provider speaking it: how
// POST /api/config/test probes the connection and how its live model catalog is fetched.
type protocolSpec struct {
	// newProbe builds a cheap, authenticated, read-only request used by the connection test.
	newProbe func(ctx context.Context, baseURL, apiKey string, extra map[string]string) (*http.Request, error)
	// probeNeeds2xx requires the probe to succeed outright. Probes that look up a dummy
	// task ID leave it unset, so any response that is not an auth or server error passes.
	probeNeeds2xx bool

	// listModels fetches the provider's live model catalog; nil means presets only.
	listModels func(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error)
	// dummyTaskProbe reports that, for this base URL, the probe looks up a dummy task and
	// so passes on any response that is not an auth, server or 404 error, overriding
	// probeNeeds2xx.
	dummyTaskProbe func(baseURL string) bool
	// notFoundHint replaces the generic "wrong path" message when the probe gets a 404;
	// %s is the probed path.
	notFoundHint string

	// extraKeys are the protocol's settings beyond base URL and key, stored as "<id>_<key>".
	extraKeys []string
}

var protocolSpecs = map[model.Protocol]protocolSpec{
	model.ProtocolArk: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newBearerRequest(ctx, http.MethodGet, baseURL+"/contents/generations/tasks?limit=1", apiKey)
		},
		// Ark's documented model list (ListFoundationModels) needs AK/SK signing, so try the
		// OpenAI-style /models with the API key; handleListModels falls back to presets if absent.
		listModels: listOpenAIModels,
	},
	model.ProtocolMiniMax: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, extra map[string]string) (*http.Request, error) {
			testURL := baseURL + "/query/video_generation?task_id=test_ping"
			if gid := extra["group_id"]; gid != "" {
				testURL += "&GroupId=" + url.QueryEscape(gid)
			}
			return newBearerRequest(ctx, http.MethodGet, testURL, apiKey)
		},
		extraKeys: []string{"group_id"},
	},
	model.ProtocolKling: {
		// Free resource-pack query (QPS <= 1); rejects bad keys with HTTP 401.
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			now := time.Now()
			testURL := fmt.Sprintf("%s/account/costs?start_time=%d&end_time=%d",
				baseURL, now.Add(-24*time.Hour).UnixMilli(), now.UnixMilli())
			return newBearerRequest(ctx, http.MethodGet, testURL, apiKey)
		},
		probeNeeds2xx: true,
	},
	model.ProtocolMidjourney: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			if base, ok := adapter.MidjourneyNativeBase(baseURL); ok {
				// The gateway authenticates before validating; an unknown id_type is then
				// a 400 invalid_request, which never creates or bills anything.
				req, err := newBearerRequest(ctx, http.MethodGet, base+"/v1/media-workstage-ping?id_type=probe", apiKey)
				if err != nil {
					return nil, err
				}
				req.Header.Set("X-Heighliner-MJ-Response-Version", "2026-10-16")
				return req, nil
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/mj/task/list-by-condition",
				strings.NewReader(`{"ids":["media-workstage-ping"]}`))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
			// midjourney-proxy reads mj-api-secret; relays read the Bearer token.
			req.Header.Set("mj-api-secret", strings.TrimSpace(apiKey))
			return req, nil
		},
		probeNeeds2xx: true,
		dummyTaskProbe: func(baseURL string) bool {
			_, native := adapter.MidjourneyNativeBase(baseURL)
			return native
		},
	},
	model.ProtocolGemini: {
		// Invalid Gemini keys come back as HTTP 400, so only a 2xx counts as success.
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newGoogleRequest(ctx, baseURL+"/models?pageSize=1", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listGoogleModels,
	},
	model.ProtocolOpenAICompatible: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newBearerRequest(ctx, http.MethodGet, baseURL+"/models", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listOpenAIModels,
		// Some OpenAI-compatible services generate and chat fine but have no model list.
		notFoundHint: "无法获取模型列表 (HTTP 404: %s)：该服务可能不提供 /models 接口，仍可保存并在下方手动添加模型 ID；也请确认 Base URL 是否包含 /v1",
	},
	model.ProtocolAnthropic: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newAnthropicRequest(ctx, baseURL+"/models?limit=1", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listAnthropicModels,
		notFoundHint:  "无法获取模型列表 (HTTP 404: %s)：该服务可能不提供 /models 接口，仍可保存并在下方手动添加模型 ID；也请确认 Base URL 是否包含 /v1",
	},
	model.ProtocolAPIMart: {
		// Model list rather than /balance: relays (e.g. new-api style ".../apimart/v1")
		// forward /models, /images and /tasks but not the balance endpoint.
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newBearerRequest(ctx, http.MethodGet, baseURL+"/models", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listAPIMartModels,
	},
	model.ProtocolLink42: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newBearerRequest(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/v1/models", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listLink42Models,
		notFoundHint:  "接口路径不存在 (HTTP 404: %s)：Base URL 请填写站点根地址，如 https://www.link42.ai，不要带 /v1",
	},
	model.ProtocolHeighliner: {
		newProbe: func(ctx context.Context, baseURL, apiKey string, _ map[string]string) (*http.Request, error) {
			return newBearerRequest(ctx, http.MethodGet, baseURL+"/media/v1/models", apiKey)
		},
		probeNeeds2xx: true,
		listModels:    listHeighlinerModels,
		extraKeys:     []string{"callback_url"},
		notFoundHint:  "接口路径不存在 (HTTP 404: %s)：Base URL 请填写网关根地址，如 https://platform.sgt.site，不要带 /v1 或 /media/v1",
	},
}

// providerSpec declares a Provider: its Protocol, where its credentials live
// (system_configs keys "<id>_api_key" / "<id>_base_url" / "<id>_<extra>", then env)
// and how it is listed by GET /api/config. Preset Providers are declared below;
// Custom Providers are rebuilt from the "custom_providers" config entry.
// A saved "<id>_name" overrides Name for both.
// Bound models are stored under "<id>_models". Until the user saves a binding, providers
// without a live catalog bind their Presets; providers with one (listModels) bind nothing,
// so the binding is exactly what the user ticked.
type providerSpec struct {
	ID             string
	Name           string
	Protocol       model.Protocol
	DefaultBaseURL string
	APIKeyEnv      string
	BaseURLEnv     string
	ExtraEnv       map[string]string // extra field key -> env var fallback (presets only)
	Presets        []boundModel      // catalog for providers without listModels
	// MockWhenUnset runs the provider on the mock adapter until it has a key.
	MockWhenUnset bool
	// Custom marks a user-added provider, which can be deleted (presets cannot).
	Custom bool
}

func (s providerSpec) protocol() protocolSpec { return protocolSpecs[s.Protocol] }

// extraKeys are the extra settings every provider of this protocol has, preset or custom.
func (s providerSpec) extraKeys() []string { return s.protocol().extraKeys }

var presetProviders = []providerSpec{
	{
		ID:             "ark",
		Name:           "火山方舟",
		Protocol:       model.ProtocolArk,
		DefaultBaseURL: "https://ark.cn-beijing.volces.com/api/v3",
		APIKeyEnv:      "ARK_API_KEY",
		BaseURLEnv:     "ARK_BASE_URL",
		Presets: []boundModel{
			img("doubao-seedream-5-0-pro-260628"),
			img("doubao-seedream-5-0-lite-260128"),
			vid("doubao-seedance-2-5-260628"),
			vid("doubao-seedance-2-0-260128"),
			chat("doubao-seed-2-1-pro-260915"),
			chat("doubao-seed-2-1-lite-260915"),
			chat("doubao-seed-2-1-turbo-260628"),
			chat("doubao-seed-2-0-mini-260428"),
		},
		MockWhenUnset: true,
	},
	{
		ID: "minimax",
		// "官方" tells it apart from MiniMax models offered through APIMart.
		Name:           "MiniMax 官方",
		Protocol:       model.ProtocolMiniMax,
		DefaultBaseURL: "https://api.minimax.chat/v1",
		APIKeyEnv:      "MINIMAX_API_KEY",
		BaseURLEnv:     "MINIMAX_BASE_URL",
		ExtraEnv:       map[string]string{"group_id": "MINIMAX_GROUP_ID"},
		Presets: []boundModel{
			vid("MiniMax-H3"),
			vid("video-01"),
		},
		MockWhenUnset: true,
	},
	{
		ID:             "kling",
		Name:           "可灵",
		Protocol:       model.ProtocolKling,
		DefaultBaseURL: "https://api-beijing.klingai.com",
		APIKeyEnv:      "KLING_API_KEY",
		BaseURLEnv:     "KLING_BASE_URL",
		Presets: []boundModel{
			img("kling-v3-omni"),
			img("kling-v3"),
			img("kling-image-o1"),
			vid("kling-3.0-omni"),
			vid("kling-3.0"),
			vid("kling-3.0-turbo"),
			vid("kling-2.6"),
		},
	},
	{
		// Midjourney has no official API; this targets the midjourney-proxy protocol
		// (/mj/...), which self-hosted proxies and new-api style relays both speak.
		// There is no official host, so DefaultBaseURL stays empty. The preset is the
		// gateway's documented imagine model; U/V bill as mj_upscale / mj_variation but
		// run as result actions, not card models. Proxy bot types (MID_JOURNEY,
		// NIJI_JOURNEY) can still be added by hand.
		ID:         "midjourney",
		Name:       "Midjourney",
		Protocol:   model.ProtocolMidjourney,
		APIKeyEnv:  "MIDJOURNEY_API_KEY",
		BaseURLEnv: "MIDJOURNEY_BASE_URL",
		Presets: []boundModel{
			img("mj_imagine"),
		},
	},
	{
		ID:             "google",
		Name:           "Google",
		Protocol:       model.ProtocolGemini,
		DefaultBaseURL: "https://generativelanguage.googleapis.com/v1beta",
		APIKeyEnv:      "GEMINI_API_KEY",
		BaseURLEnv:     "GEMINI_BASE_URL",
	},
	{
		ID:             "openai",
		Name:           "OpenAI",
		Protocol:       model.ProtocolOpenAICompatible,
		DefaultBaseURL: "https://api.openai.com/v1",
		APIKeyEnv:      "OPENAI_API_KEY",
		BaseURLEnv:     "OPENAI_BASE_URL",
	},
	{
		ID:             "anthropic",
		Name:           "Anthropic",
		Protocol:       model.ProtocolAnthropic,
		DefaultBaseURL: "https://api.anthropic.com/v1",
		APIKeyEnv:      "ANTHROPIC_API_KEY",
		BaseURLEnv:     "ANTHROPIC_BASE_URL",
	},
	{
		// APIMart aggregates many vendors behind one OpenAI-style key.
		ID:             "apimart",
		Name:           "APIMart",
		Protocol:       model.ProtocolAPIMart,
		DefaultBaseURL: "https://api.apimart.ai/v1",
		APIKeyEnv:      "APIMART_API_KEY",
		BaseURLEnv:     "APIMART_BASE_URL",
	},
	{
		ID:             "link42",
		Name:           "LINK42",
		Protocol:       model.ProtocolLink42,
		DefaultBaseURL: "https://www.link42.ai",
		APIKeyEnv:      "LINK42_API_KEY",
		BaseURLEnv:     "LINK42_BASE_URL",
	},
}

// customProvidersKey holds the Custom Providers, in creation order, as JSON.
const customProvidersKey = "custom_providers"

// customProviderRecord is one Custom Provider's identity; everything else lives
// under its "<id>_*" config keys like a preset's.
type customProviderRecord struct {
	ID       string         `json:"id"`
	Protocol model.Protocol `json:"protocol"`
}

func customProviderRecords(stored map[string]string) []customProviderRecord {
	var records []customProviderRecord
	if raw := stored[customProvidersKey]; raw != "" {
		_ = json.Unmarshal([]byte(raw), &records)
	}
	return records
}

// allProviders lists the preset providers, then the custom ones in creation order.
func allProviders(stored map[string]string) []providerSpec {
	specs := append([]providerSpec(nil), presetProviders...)
	for _, r := range customProviderRecords(stored) {
		specs = append(specs, providerSpec{ID: r.ID, Name: r.ID, Protocol: r.Protocol, Presets: protocolPresets(r.Protocol), Custom: true})
	}
	return specs
}

// protocolPresets are the built-in models of the preset provider speaking protocol, which
// a custom provider of that protocol offers too (a second Ark account, another MJ proxy).
func protocolPresets(protocol model.Protocol) []boundModel {
	for _, spec := range presetProviders {
		if spec.Protocol == protocol {
			return spec.Presets
		}
	}
	return nil
}

func findProvider(stored map[string]string, id string) (providerSpec, bool) {
	for _, spec := range allProviders(stored) {
		if spec.ID == id {
			return spec, true
		}
	}
	return providerSpec{}, false
}

// providerName is the provider's display name: the saved one, else its default.
func providerName(spec providerSpec, stored map[string]string) string {
	if v := strings.TrimSpace(stored[spec.ID+"_name"]); v != "" {
		return v
	}
	return spec.Name
}

// nameTakenBy returns the provider other than exceptID already using name
// (compared trimmed and case-insensitively), if any.
func nameTakenBy(stored map[string]string, name, exceptID string) (providerSpec, bool) {
	name = strings.TrimSpace(name)
	for _, spec := range allProviders(stored) {
		if spec.ID != exceptID && strings.EqualFold(providerName(spec, stored), name) {
			return spec, true
		}
	}
	return providerSpec{}, false
}

// providerView is the masked, client-safe state of one provider.
type providerView struct {
	ID            string                 `json:"id"`
	Name          string                 `json:"name"`
	Protocol      model.Protocol         `json:"protocol"`
	Preset        bool                   `json:"preset"`
	BaseURL       string                 `json:"base_url"`
	IsConfigured  bool                   `json:"is_configured"`
	MaskedKey     string                 `json:"masked_key"`
	Extra         map[string]string      `json:"extra,omitempty"`
	Models        []boundModel           `json:"models"`
	TextRoutes    map[string][]llm.Route `json:"text_routes,omitempty"`
	CanListModels bool                   `json:"can_list_models"`
	// Presets are the provider's built-in models, offered as "恢复默认" in the binding panel.
	Presets []boundModel `json:"presets,omitempty"`
}

// providerValue reads one setting, preferring the stored config over the env var,
// the DB -> ENV precedence adapters are built with.
func providerValue(spec providerSpec, stored map[string]string, key, env string) string {
	if v := strings.TrimSpace(stored[spec.ID+"_"+key]); v != "" {
		return v
	}
	if env != "" {
		return strings.TrimSpace(os.Getenv(env))
	}
	return ""
}

// ProviderCredentials resolves a provider's base URL and API key from stored config
// and env, falling back to the provider's default base URL.
func ProviderCredentials(stored map[string]string, id string) (baseURL, apiKey string) {
	spec, ok := findProvider(stored, id)
	if !ok {
		return "", ""
	}
	baseURL = providerValue(spec, stored, "base_url", spec.BaseURLEnv)
	if baseURL == "" {
		baseURL = spec.DefaultBaseURL
	}
	return baseURL, providerValue(spec, stored, "api_key", spec.APIKeyEnv)
}

// providerExtras resolves a provider's extra fields (e.g. MiniMax group_id) from stored config and env.
func providerExtras(spec providerSpec, stored map[string]string) map[string]string {
	var extra map[string]string
	for _, key := range spec.extraKeys() {
		if val := providerValue(spec, stored, key, spec.ExtraEnv[key]); val != "" {
			if extra == nil {
				extra = make(map[string]string)
			}
			extra[key] = val
		}
	}
	return extra
}

func resolveProvider(spec providerSpec, stored map[string]string) providerView {
	baseURL, apiKey := ProviderCredentials(stored, spec.ID)
	models := boundModels(spec, stored)
	return providerView{
		TextRoutes:    textRoutes(spec, stored, baseURL, models),
		ID:            spec.ID,
		Name:          providerName(spec, stored),
		Protocol:      spec.Protocol,
		Preset:        !spec.Custom,
		BaseURL:       baseURL,
		IsConfigured:  apiKey != "",
		MaskedKey:     adapter.MaskSecret(apiKey),
		Extra:         providerExtras(spec, stored),
		Models:        models,
		CanListModels: spec.protocol().listModels != nil,
		Presets:       spec.Presets,
	}
}

// liveAdapter builds the adapter a provider runs on with its current credentials: the
// real one once it has a key, the mock for providers that run mocked without one, else none
// (including protocols that only store configuration so far).
func liveAdapter(spec providerSpec, stored map[string]string) (adapter.ProviderAdapter, bool) {
	baseURL, apiKey := ProviderCredentials(stored, spec.ID)
	if apiKey != "" {
		return adapter.NewProviderAdapter(spec.Protocol, spec.ID, baseURL, apiKey, providerExtras(spec, stored))
	}
	if spec.MockWhenUnset {
		return adapter.NewFakeProviderAdapter(spec.ID), true
	}
	return nil, false
}

// ProviderAdapters builds the startup adapter set for every provider, preset and
// custom, from stored config and env (DB -> ENV precedence).
func ProviderAdapters(stored map[string]string) map[string]adapter.ProviderAdapter {
	adapters := make(map[string]adapter.ProviderAdapter)
	for _, spec := range allProviders(stored) {
		if a, ok := liveAdapter(spec, stored); ok {
			if _, isFake := a.(*adapter.FakeProviderAdapter); isFake {
				log.Printf("[INFO] %s has no API key; using the mock adapter", spec.ID)
			}
			adapters[spec.ID] = a
		}
	}
	return adapters
}

// boundModels returns the user's saved binding, else the provider's presets (empty
// for providers with a live catalog). An explicitly saved empty list stays empty.
func boundModels(spec providerSpec, stored map[string]string) []boundModel {
	models := spec.Presets
	if raw, ok := stored[spec.ID+"_models"]; ok {
		var saved []boundModel
		// An empty saved list is what a provider that could not run yet persisted; it
		// must not hide the preset models once the provider can.
		if err := json.Unmarshal([]byte(raw), &saved); err == nil && (len(saved) > 0 || len(spec.Presets) == 0) {
			models = saved
		}
	}
	if models == nil {
		models = []boundModel{}
	}
	if caps := storedCapabilities(stored, spec.ID); len(caps) > 0 {
		withCaps := make([]boundModel, len(models))
		for i, m := range models {
			m.Capability = caps[m.ID]
			withCaps[i] = m
		}
		models = withCaps
	}
	return models
}

// capabilitiesKey stores a provider's capability descriptors, model ID -> descriptor.
func capabilitiesKey(id string) string { return id + "_capabilities" }

// storedCapabilities reads the capability descriptors last fetched for a provider.
func storedCapabilities(stored map[string]string, id string) map[string]json.RawMessage {
	var caps map[string]json.RawMessage
	if raw := stored[capabilitiesKey(id)]; raw != "" {
		_ = json.Unmarshal([]byte(raw), &caps)
	}
	return caps
}

// catalogCapabilities collects the descriptors a fetched catalog carries; nil when it carries none.
func catalogCapabilities(models []boundModel) map[string]json.RawMessage {
	var caps map[string]json.RawMessage
	for _, m := range models {
		if len(m.Capability) == 0 {
			continue
		}
		if caps == nil {
			caps = make(map[string]json.RawMessage)
		}
		caps[m.ID] = m.Capability
	}
	return caps
}

// bindableTypes are what a model can be bound as: image, video and 3D cards, and chat
// (LLMs for text cards).
var bindableTypes = map[string]bool{"image": true, "video": true, "3d": true, "chat": true}

// sanitizeBoundModels trims, dedupes and keeps only bindable types. Descriptors are
// dropped: they are saved from the fetched catalog, not from what the client sends.
func sanitizeBoundModels(in []boundModel) []boundModel {
	out := make([]boundModel, 0, len(in))
	seen := make(map[string]bool)
	for _, m := range in {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] || !bindableTypes[m.Type] {
			continue
		}
		seen[id] = true
		saved := boundModel{ID: id, Type: m.Type}
		if m.Type == "chat" {
			saved.TextOverrides = m.TextOverrides
		}
		out = append(out, saved)
	}
	return out
}

func newBearerRequest(ctx context.Context, method, target, apiKey string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	return req, nil
}

func newGoogleRequest(ctx context.Context, target, apiKey string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", strings.TrimSpace(apiKey))
	return req, nil
}

// newAnthropicRequest is a GET carrying Anthropic's key and version headers, never a Bearer token.
func newAnthropicRequest(ctx context.Context, target, apiKey string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", strings.TrimSpace(apiKey))
	req.Header.Set("anthropic-version", llm.AnthropicVersion)
	return req, nil
}

// httpStatusError is a non-2xx provider response, kept typed so callers can retry
// on specific statuses.
type httpStatusError struct {
	Status  int
	Message string
}

func (e *httpStatusError) Error() string {
	prefix := fmt.Sprintf("服务商返回 HTTP %d", e.Status)
	if e.Status == 401 || e.Status == 403 {
		prefix = fmt.Sprintf("API Key 鉴权失败 (HTTP %d)", e.Status)
	}
	if e.Message != "" {
		return prefix + ": " + e.Message
	}
	return prefix
}

// providerMessage pulls a short error message out of common error envelopes.
func providerMessage(body []byte) string {
	var env struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if json.Unmarshal(body, &env) == nil {
		var obj struct {
			Message string `json:"message"`
		}
		if len(env.Error) > 0 && json.Unmarshal(env.Error, &obj) == nil && obj.Message != "" {
			return obj.Message
		}
		if env.Message != "" {
			return env.Message
		}
	}
	text := strings.TrimSpace(string(body))
	if len(text) > 200 {
		text = text[:200] + "..."
	}
	return text
}

// fetchJSON performs req and decodes a 2xx JSON body into out.
func fetchJSON(client *http.Client, req *http.Request, out any) error {
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("网络连接失败: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &httpStatusError{Status: resp.StatusCode, Message: providerMessage(body)}
	}
	if isHTMLResponse(resp) {
		return fmt.Errorf("%s 返回的是网页而不是 API，Base URL 的路径可能不对（通常以 /v1 或 /v1beta 结尾）", req.URL.Path)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("无法解析模型列表: %w", err)
	}
	return nil
}

// inferModelType guesses what a model generates from its ID, for catalogs that
// do not say (OpenAI, Gemini).
func inferModelType(id string) string {
	s := strings.ToLower(id)
	// Image keywords are checked first so e.g. "wan2.7-image" is not taken for a "wan" video model.
	for _, k := range []string{"image", "dall-e", "imagen", "seedream", "midjourney", "flux", "banana",
		"ideogram", "recraft", "sdxl", "stable-diffusion"} {
		if strings.Contains(s, k) {
			return "image"
		}
	}
	for _, k := range []string{"sora", "veo", "seedance", "video", "hailuo", "kling", "minimax-h", "vidu",
		"wan2", "wan3", "skyreels", "happyhorse", "pixverse", "t2v", "i2v", "r2v"} {
		if strings.Contains(s, k) {
			return "video"
		}
	}
	for _, k := range []string{"tts", "audio", "whisper", "speech", "music", "suno"} {
		if strings.Contains(s, k) {
			return "audio"
		}
	}
	if strings.Contains(s, "embedding") || strings.Contains(s, "moderation") {
		return "other"
	}
	return "chat"
}

// sortModels puts image models first, then video, 3D, chat, then the rest, each alphabetically.
func sortModels(models []boundModel) []boundModel {
	rank := map[string]int{"image": 0, "video": 1, "3d": 2, "chat": 3, "audio": 4}
	sort.SliceStable(models, func(i, j int) bool {
		ri, ok := rank[models[i].Type]
		if !ok {
			ri = 5
		}
		rj, ok := rank[models[j].Type]
		if !ok {
			rj = 5
		}
		if ri != rj {
			return ri < rj
		}
		return models[i].ID < models[j].ID
	})
	return models
}

func listLink42Models(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	req, err := newBearerRequest(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/v1/models", apiKey)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Data []struct {
			ID           string          `json:"id"`
			Modality     string          `json:"modality"`
			Capabilities json.RawMessage `json:"capabilities"`
			ImageOptions json.RawMessage `json:"image_options"`
			VideoOptions json.RawMessage `json:"video_options"`
		} `json:"data"`
	}
	if err := fetchJSON(client, req, &resp); err != nil {
		return nil, err
	}
	models := make([]boundModel, 0, len(resp.Data))
	for _, m := range resp.Data {
		kind := m.Modality
		if kind != "image" && kind != "video" && kind != "chat" {
			kind = adapter.Link42ModelType(m.ID)
			if kind == "" {
				kind = inferModelType(m.ID)
			}
		}
		models = append(models, boundModel{ID: m.ID, Type: kind, Capability: link42CatalogJSON(m.Capabilities, m.ImageOptions, m.VideoOptions)})
	}
	return sortModels(models), nil
}

// link42CatalogJSON keeps the plaza specs (image_options, video_options, capabilities)
// so cards can offer that model's resolutions and ratios after the list is fetched.
func link42CatalogJSON(capabilities, imageOptions, videoOptions json.RawMessage) json.RawMessage {
	payload := map[string]json.RawMessage{}
	if len(capabilities) > 0 && string(capabilities) != "null" {
		payload["capabilities"] = capabilities
	}
	if len(imageOptions) > 0 && string(imageOptions) != "null" {
		payload["image_options"] = imageOptions
	}
	if len(videoOptions) > 0 && string(videoOptions) != "null" {
		payload["video_options"] = videoOptions
	}
	if len(payload) == 0 {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil
	}
	return raw
}

func listOpenAIModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	req, err := newBearerRequest(ctx, http.MethodGet, baseURL+"/models", apiKey)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := fetchJSON(client, req, &resp); err != nil {
		return nil, err
	}
	models := make([]boundModel, 0, len(resp.Data))
	for _, m := range resp.Data {
		models = append(models, boundModel{ID: m.ID, Type: inferModelType(m.ID)})
	}
	return sortModels(models), nil
}

// listAnthropicModels pages through /models; every Anthropic model is a chat model.
func listAnthropicModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	var models []boundModel
	afterID := ""
	for range 5 {
		target := baseURL + "/models?limit=1000"
		if afterID != "" {
			target += "&after_id=" + url.QueryEscape(afterID)
		}
		req, err := newAnthropicRequest(ctx, target, apiKey)
		if err != nil {
			return nil, err
		}
		var resp struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
			HasMore bool   `json:"has_more"`
			LastID  string `json:"last_id"`
		}
		if err := fetchJSON(client, req, &resp); err != nil {
			return nil, err
		}
		for _, m := range resp.Data {
			models = append(models, chat(m.ID))
		}
		if !resp.HasMore || resp.LastID == "" {
			break
		}
		afterID = resp.LastID
	}
	return sortModels(models), nil
}

func listGoogleModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	var models []boundModel
	pageToken := ""
	for range 5 {
		target := baseURL + "/models?pageSize=1000"
		if pageToken != "" {
			target += "&pageToken=" + url.QueryEscape(pageToken)
		}
		req, err := newGoogleRequest(ctx, target, apiKey)
		if err != nil {
			return nil, err
		}
		var resp struct {
			Models []struct {
				Name string `json:"name"`
			} `json:"models"`
			NextPageToken string `json:"nextPageToken"`
			// Some relays (new-api) answer /v1beta/models in OpenAI's shape instead.
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		if err := fetchJSON(client, req, &resp); err != nil {
			return nil, err
		}
		for _, m := range resp.Models {
			id := strings.TrimPrefix(m.Name, "models/")
			models = append(models, boundModel{ID: id, Type: inferModelType(id)})
		}
		for _, m := range resp.Data {
			id := strings.TrimPrefix(m.ID, "models/")
			models = append(models, boundModel{ID: id, Type: inferModelType(id)})
		}
		if resp.NextPageToken == "" {
			break
		}
		pageToken = resp.NextPageToken
	}
	return sortModels(models), nil
}

func listAPIMartModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	var resp struct {
		Data []struct {
			ID       string `json:"id"`
			Category string `json:"category"`
		} `json:"data"`
	}
	// expand=category tags each model image/video, but relays that forward APIMart
	// (e.g. ".../apimart/v1") may reject the parameter; retry the plain list and
	// infer types from IDs instead.
	fetch := func(target string) error {
		req, err := newBearerRequest(ctx, http.MethodGet, target, apiKey)
		if err != nil {
			return err
		}
		return fetchJSON(client, req, &resp)
	}
	if err := fetch(baseURL + "/models?expand=category"); err != nil {
		var statusErr *httpStatusError
		if !errors.As(err, &statusErr) || statusErr.Status == 401 || statusErr.Status == 403 {
			return nil, err
		}
		if err := fetch(baseURL + "/models"); err != nil {
			return nil, err
		}
	}
	models := make([]boundModel, 0, len(resp.Data))
	for _, m := range resp.Data {
		typ := m.Category
		switch typ {
		case "image", "video", "chat", "audio":
		default:
			typ = inferModelType(m.ID)
		}
		models = append(models, boundModel{ID: m.ID, Type: typ})
	}
	return sortModels(models), nil
}

// heighlinerMediaTypes maps a media catalog model's type to the card kind it binds as.
var heighlinerMediaTypes = map[string]string{"image": "image", "video": "video", "3d": "3d"}

// listHeighlinerModels reads both catalogs of a Heighliner gateway (baseURL is its root):
// /media/v1/models binds image, video and 3D models with their capability descriptors,
// and /v1/models adds the chat models, those served over Chat Completions ("openai")
// that are not media models (Seedream lists "openai" there too).
func listHeighlinerModels(ctx context.Context, client *http.Client, baseURL, apiKey string) ([]boundModel, error) {
	req, err := newBearerRequest(ctx, http.MethodGet, baseURL+"/media/v1/models", apiKey)
	if err != nil {
		return nil, err
	}
	var media struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := fetchJSON(client, req, &media); err != nil {
		return nil, err
	}
	var models []boundModel
	mediaIDs := make(map[string]bool)
	for _, raw := range media.Data {
		var m struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &m) != nil || m.ID == "" {
			continue
		}
		mediaIDs[m.ID] = true
		typ, ok := heighlinerMediaTypes[m.Type]
		if !ok {
			continue // a kind no card runs yet
		}
		models = append(models, boundModel{ID: m.ID, Type: typ, Capability: raw})
	}

	req, err = newBearerRequest(ctx, http.MethodGet, baseURL+"/v1/models", apiKey)
	if err != nil {
		return nil, err
	}
	var text struct {
		Data []struct {
			ID                     string          `json:"id"`
			SupportedEndpointTypes []string        `json:"supported_endpoint_types"`
			NativeEndpointTypes    json.RawMessage `json:"native_endpoint_types"`
		} `json:"data"`
	}
	if err := fetchJSON(client, req, &text); err != nil {
		return nil, err
	}
	for _, m := range text.Data {
		// Text models are the entries whose native_endpoint_types is an array (maybe []);
		// image, video and 3D models carry null there but may still list "openai" among
		// their supported types, so that field alone would mix them in.
		native := bytes.TrimSpace(m.NativeEndpointTypes)
		if mediaIDs[m.ID] || len(native) == 0 || native[0] != '[' {
			continue
		}
		var natives []string
		_ = json.Unmarshal(native, &natives)
		b := chat(m.ID)
		for _, t := range m.SupportedEndpointTypes {
			w := map[string]llm.Wire{"openai": llm.Chat, "openai-response": llm.Responses, "anthropic": llm.Messages, "gemini": llm.Gemini}[t]
			if w != "" {
				b.TextCatalog = append(b.TextCatalog, llm.Route{Wire: w, Native: slices.Contains(natives, t), Stream: "unknown"})
			}
		}
		if len(b.TextCatalog) > 0 {
			models = append(models, b)
		}
	}
	return sortModels(models), nil
}
