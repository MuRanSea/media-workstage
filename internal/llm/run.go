package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"media-workstage/internal/model"
)

type Event struct {
	Kind      string `json:"type"`
	Text      string `json:"text,omitempty"`
	RequestID string `json:"request_id,omitempty"`
}
type Failure struct{ Code, Message, RequestID string }

func (f *Failure) Error() string  { return f.Message }
func fail(code, msg string) error { return &Failure{Code: code, Message: msg} }

const maxOutput = 8 << 20
const maxFrame = 1 << 20

type limits struct{ first, idle, buffered time.Duration }

func Run(ctx context.Context, client *http.Client, p model.Protocol, base, key string, req Request, plan Plan, emit func(Event) error) error {
	return run(ctx, client, p, base, key, req, plan, emit, limits{5 * time.Minute, 5 * time.Minute, 15 * time.Minute})
}
func run(parent context.Context, client *http.Client, p model.Protocol, base, key string, req Request, plan Plan, emit func(Event) error, lim limits) (err error) {
	prep, cancelPrep := context.WithTimeout(parent, time.Minute)
	h, err := buildRequest(prep, client, p, base, key, req, plan)
	cancelPrep()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	h = h.WithContext(ctx)
	var timer *time.Timer
	arm := func(d time.Duration, code, msg string) {
		if timer != nil {
			timer.Stop()
		}
		timer = time.AfterFunc(d, func() { cancel(fail(code, msg)) })
	}
	defer func() {
		timer.Stop()
		if cause := context.Cause(ctx); cause != nil {
			err = cause
		}
	}()
	if plan.Mode == "stream" {
		arm(lim.first, "first_event_timeout", "等待服务商首个事件超时")
	} else {
		arm(lim.buffered, "buffered_timeout", "等待完整结果超时")
	}
	resp, err := client.Do(h)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	requestID := resp.Header.Get("x-request-id")
	if requestID == "" {
		requestID = resp.Header.Get("request-id")
	}
	if requestID == "" {
		requestID = resp.Header.Get("x-goog-request-id")
	}
	defer func() {
		if err != nil && requestID != "" {
			var f *Failure
			if errors.As(err, &f) {
				err = &Failure{Code: f.Code, Message: f.Message, RequestID: requestID}
			} else {
				err = &Failure{Code: "upstream_error", Message: err.Error(), RequestID: requestID}
			}
		}
	}()
	if resp.StatusCode/100 != 2 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return fmt.Errorf("服务商返回 HTTP %d: %s", resp.StatusCode, errorText(body))
	}
	started, visible, total := false, false, 0
	var filter thinkFilter
	var state decodeState
	start := func() error {
		if started {
			return nil
		}
		started = true
		return emit(Event{Kind: "started", RequestID: requestID})
	}
	push := func(s string) error {
		if s == "" {
			return nil
		}
		total += len(s)
		if total > maxOutput {
			return fail("output_limit", "文本超过大小上限")
		}
		if strings.TrimSpace(s) != "" {
			visible = true
		}
		return emit(Event{Kind: "text_delta", Text: s})
	}
	consume := func(data []byte, stream bool) (bool, error) {
		f, decodeErr := state.decode(plan.Wire, data, stream)
		if !f.activity && f.text == "" && !f.end {
			return false, decodeErr
		}
		if err := start(); err != nil {
			return false, err
		}
		if stream {
			arm(lim.idle, "upstream_idle_timeout", "服务商长时间没有返回有效进展")
		}
		s, thought := filter.add(f.text)
		if thought || f.thinking {
			if err := emit(Event{Kind: "thinking"}); err != nil {
				return false, err
			}
		}
		if err := push(s); err != nil {
			return false, err
		}
		if decodeErr != nil {
			return false, decodeErr
		}
		if f.end {
			if !filter.hidden {
				if err := push(filter.pending); err != nil {
					return false, err
				}
			}
			if !visible {
				return false, fail("empty_output", "模型没有返回正文")
			}
			return true, emit(Event{Kind: "completed"})
		}
		return false, nil
	}
	if plan.Mode != "stream" {
		raw, err := io.ReadAll(io.LimitReader(resp.Body, maxOutput+1))
		if err != nil {
			return err
		}
		if len(raw) > maxOutput {
			return fail("output_limit", "响应超过大小上限")
		}
		_, err = consume(raw, false)
		return err
	}
	if !strings.HasPrefix(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		return fail("not_streaming", "服务商未返回 SSE 流；可手动选择非流式后重新生成")
	}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 4096), maxFrame)
	var frame bytes.Buffer
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			if frame.Len() == 0 {
				continue
			}
			data := bytes.TrimSpace(frame.Bytes())
			if bytes.Equal(data, []byte("[DONE]")) {
				break
			}
			end, e := consume(data, true)
			frame.Reset()
			if e != nil || end {
				return e
			}
			continue
		}
		if value, ok := strings.CutPrefix(line, "data:"); ok {
			if frame.Len()+len(value)+1 > maxFrame {
				return fail("frame_limit", "单个流事件过大")
			}
			frame.WriteString(strings.TrimPrefix(value, " "))
			frame.WriteByte('\n')
		}
	}
	if err := scanner.Err(); err != nil {
		return fail("stream_interrupted", "读取服务商事件流中断："+err.Error())
	}
	return fail("stream_interrupted", "服务商连接已中断，未收到正常完成标记")
}

func buildRequest(ctx context.Context, client *http.Client, p model.Protocol, base, key string, req Request, plan Plan) (*http.Request, error) {
	base = strings.TrimRight(base, "/")
	gateway := p == model.ProtocolHeighliner
	prefix := ""
	if gateway || p == model.ProtocolLink42 {
		prefix = "/v1"
	}
	// A relay commonly supplies its versioned OpenAI base. Keep any deployment prefix,
	// changing just the final version segment for a manually bound Google route.
	if !gateway && plan.Wire == Gemini && strings.HasSuffix(base, "/v1") && p != model.ProtocolGemini {
		base = strings.TrimSuffix(base, "/v1") + "/v1beta"
	}
	if !gateway && plan.Wire != Gemini && strings.HasSuffix(base, "/v1beta") && p == model.ProtocolGemini {
		base = strings.TrimSuffix(base, "/v1beta") + "/v1"
	}
	var path string
	var body map[string]any
	var err error
	switch plan.Wire {
	case Chat:
		body = chatBody(req)
		path = prefix + "/chat/completions"
		if p == model.ProtocolMiniMax {
			path = "/text/chatcompletion_v2"
		}
	case Responses:
		parts := []map[string]string{{"type": "input_text", "text": req.Prompt}}
		for _, img := range req.Images {
			parts = append(parts, map[string]string{"type": "input_image", "image_url": img})
		}
		path = prefix + "/responses"
		body = map[string]any{"model": req.Model, "input": []map[string]any{{"role": "user", "content": parts}}}
		if req.System != "" {
			body["instructions"] = req.System
		}
	case Messages:
		path = prefix + "/messages"
		body, err = messagesBody(ctx, client, req)
	case Gemini:
		id := strings.TrimPrefix(req.Model, "models/")
		if id == "" || strings.ContainsAny(id, "/\\?#") || id == ".." || id == "." {
			return nil, errors.New("无效的 Gemini 模型 ID")
		}
		path = "/models/" + url.PathEscape(id) + ":generateContent"
		if plan.Mode == "stream" {
			path = strings.TrimSuffix(path, ":generateContent") + ":streamGenerateContent?alt=sse"
		}
		if gateway {
			path = "/v1beta" + path
		}
		body, err = geminiBody(ctx, client, req)
	default:
		return nil, errors.New("未知文本协议")
	}
	if err != nil {
		return nil, err
	}
	if plan.Mode == "stream" && plan.Wire != Gemini {
		body["stream"] = true
	}
	if plan.Effort != "" || plan.Budget != nil {
		switch plan.Profile {
		case "ark_switch":
			body["thinking"] = map[string]string{"type": plan.Effort}
		case "adaptive":
			body["thinking"] = map[string]string{"type": "adaptive"}
			body["output_config"] = map[string]string{"effort": plan.Effort}
		case "effort":
			if plan.Wire == Responses {
				body["reasoning"] = map[string]string{"effort": plan.Effort}
			} else {
				body["reasoning_effort"] = plan.Effort
			}
		case "levels", "budget":
			if plan.Wire == Messages {
				body["thinking"] = map[string]any{"type": "enabled", "budget_tokens": plan.Budget}
			} else {
				cfg := map[string]any{}
				if plan.Budget != nil {
					cfg["thinkingBudget"] = *plan.Budget
				} else {
					cfg["thinkingLevel"] = strings.ToUpper(plan.Effort)
				}
				body["generationConfig"] = map[string]any{"thinkingConfig": cfg}
			}
		}
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	h, err := http.NewRequestWithContext(ctx, "POST", base+path, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	h.Header.Set("Content-Type", "application/json")
	if plan.Mode == "stream" {
		h.Header.Set("Accept", "text/event-stream")
	}
	if plan.Wire == Messages {
		h.Header.Set("anthropic-version", AnthropicVersion)
	}
	switch {
	case gateway || plan.Wire == Chat || plan.Wire == Responses:
		h.Header.Set("Authorization", "Bearer "+key)
	case plan.Wire == Messages:
		h.Header.Set("x-api-key", key)
	case plan.Wire == Gemini:
		h.Header.Set("x-goog-api-key", key)
	}
	return h, nil
}

// Hold only a possible split tag, never the hidden reasoning text itself.
type thinkFilter struct {
	pending string
	hidden  bool
}

func (f *thinkFilter) add(s string) (string, bool) {
	s = f.pending + s
	f.pending = ""
	var out strings.Builder
	thought := false
	for s != "" {
		tag := "<think>"
		if f.hidden {
			tag = "</think>"
			thought = true
		}
		if i := strings.Index(s, tag); i >= 0 {
			if !f.hidden {
				out.WriteString(s[:i])
			}
			f.hidden = !f.hidden
			s = s[i+len(tag):]
			continue
		}
		k := min(len(s), len(tag)-1)
		for k > 0 && !strings.HasSuffix(s, tag[:k]) {
			k--
		}
		if !f.hidden {
			out.WriteString(s[:len(s)-k])
		}
		f.pending = s[len(s)-k:]
		break
	}
	return out.String(), thought
}
