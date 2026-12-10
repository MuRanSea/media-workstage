package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"media-workstage/internal/model"

	"github.com/stretchr/testify/require"
)

// The tests exercise the HTTP wire, not just the names in a capability table.
func TestWireReturnModes(t *testing.T) {
	for _, tc := range []struct {
		w                                              Wire
		endpoint, profile, effort, json, delta, finish string
	}{
		{Chat, "/v1/chat/completions", "effort", "high", `{"choices":[{"message":{"content":"答"},"finish_reason":"stop"}]}`, `{"choices":[{"delta":{"content":"答"}}]}`, `{"choices":[{"delta":{},"finish_reason":"stop"}]}`},
		{Responses, "/v1/responses", "effort", "high", `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"答"}]}]}`, `{"type":"response.output_text.delta","delta":"答"}`, `{"type":"response.completed"}`},
		{Messages, "/v1/messages", "adaptive", "high", `{"content":[{"type":"text","text":"答"}],"stop_reason":"end_turn"}`, `{"type":"content_block_delta","delta":{"type":"text_delta","text":"答"}}`, `{"type":"message_delta","delta":{"stop_reason":"end_turn"}}` + "\n\ndata: " + `{"type":"message_stop"}`},
		{Gemini, "/v1beta/models/m:generateContent", "levels", "high", `{"candidates":[{"content":{"parts":[{"thought":true,"text":"私密"},{"text":"答"}]},"finishReason":"STOP"}]}`, `{"candidates":[{"content":{"parts":[{"text":"答"}]}}]}`, `{"candidates":[{"finishReason":"STOP"}]}`},
	} {
		for _, mode := range []string{"stream", "buffered"} {
			t.Run(string(tc.w)+"/"+mode, func(t *testing.T) {
				var got map[string]any
				var path, auth string
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					path = r.URL.RequestURI()
					auth = r.Header.Get("Authorization")
					json.NewDecoder(r.Body).Decode(&got)
					if mode == "buffered" {
						io.WriteString(w, tc.json)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(w, "data: %s\n\ndata: %s\n\n", tc.delta, tc.finish)
				}))
				defer srv.Close()
				var events []string
				var output string
				err := Run(context.Background(), srv.Client(), model.ProtocolHeighliner, srv.URL, "test", Request{Model: "m", Prompt: "p", System: "sys", Images: []string{"data:image/png;base64,AAAA"}}, Plan{Wire: tc.w, Mode: mode, Profile: tc.profile, Effort: tc.effort}, func(e Event) error { events = append(events, e.Kind); output += e.Text; return nil })
				require.NoError(t, err)
				require.Equal(t, "答", output)
				require.Equal(t, "started", events[0])
				require.Equal(t, "completed", events[len(events)-1])
				ep := tc.endpoint
				if tc.w == Gemini && mode == "stream" {
					ep = "/v1beta/models/m:streamGenerateContent?alt=sse"
				}
				require.Equal(t, ep, path)
				require.Equal(t, "Bearer test", auth)
				if mode == "stream" && tc.w != Gemini {
					require.Equal(t, true, got["stream"])
				} else {
					require.NotContains(t, got, "stream")
				}
				raw, _ := json.Marshal(got)
				require.Contains(t, string(raw), "AAAA")
				require.Contains(t, string(raw), "sys")
				switch tc.w {
				case Chat:
					require.Equal(t, "high", got["reasoning_effort"])
				case Responses:
					require.Equal(t, map[string]any{"effort": "high"}, got["reasoning"])
				case Messages:
					require.Equal(t, map[string]any{"type": "adaptive"}, got["thinking"])
				case Gemini:
					require.Contains(t, string(raw), `"thinkingLevel":"HIGH"`)
				}
			})
		}
	}
}
func TestModelSpecificPlans(t *testing.T) {
	const p = model.ProtocolOpenAICompatible
	official := Routes(p, "https://api.openai.com/v1", "gpt-5", nil, nil)
	v, e := Resolve(p, official, Choice{Wire: Responses, Mode: "auto", Effort: "high"}, false)
	require.NoError(t, e)
	require.Equal(t, "stream", v.Mode)
	other := Routes(p, "https://relay.invalid/v1", "gpt-5", nil, nil)
	_, e = Resolve(p, other, Choice{Wire: Responses, Effort: "high"}, false)
	require.Error(t, e)
	v, e = Resolve(p, other, Choice{Wire: "auto", Mode: "auto"}, false)
	require.NoError(t, e)
	require.Equal(t, "buffered", v.Mode)
	_, e = Resolve(p, other, Choice{Wire: Chat, Effort: "high"}, false)
	require.Error(t, e)
	r := Routes(model.ProtocolHeighliner, "http://local", "m", []Route{{Wire: Responses, Native: true, Stream: "unknown"}}, Overrides{Chat: {Stream: "yes"}, Responses: {Stream: "no"}})
	_, e = Resolve(model.ProtocolHeighliner, r, Choice{Wire: "auto", Mode: "stream"}, false)
	require.Error(t, e)
	v, e = Resolve(model.ProtocolHeighliner, r, Choice{Wire: "auto", Mode: "auto"}, false)
	require.NoError(t, e)
	require.Equal(t, Responses, v.Wire)
	require.Equal(t, "buffered", v.Mode)
	g := Routes(model.ProtocolGemini, "https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-flash", nil, nil)
	z := 0
	v, e = Resolve(model.ProtocolGemini, g, Choice{Budget: &z, Mode: "stream"}, false)
	require.NoError(t, e)
	require.NotNil(t, v.Budget)
	z = 25000
	_, e = Resolve(model.ProtocolGemini, g, Choice{Budget: &z, Mode: "stream"}, false)
	require.Error(t, e)
	a := Routes(model.ProtocolArk, "https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-2-1-pro-260915", nil, nil)
	v, e = Resolve(model.ProtocolArk, a, Choice{Wire: "legacy", Mode: "buffered", LegacyThinking: true}, false)
	require.NoError(t, e)
	require.Equal(t, "disabled", v.Effort)
	v, e = Resolve(model.ProtocolArk, a, Choice{Wire: Responses, Mode: "stream"}, false)
	require.NoError(t, e)
	require.Empty(t, v.Effort)
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestRealDeadlinesWithVirtualTime(t *testing.T) {
	for _, scenario := range []string{"thinking-over-180s", "ping-only", "never-started", "buffered"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
					rd, wr := io.Pipe()
					go func() { <-r.Context().Done(); rd.CloseWithError(r.Context().Err()) }()
					go func() {
						defer wr.Close()
						if scenario == "buffered" || scenario == "never-started" {
							<-r.Context().Done()
							return
						}
						fmt.Fprint(wr, "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n")
						for range 4 {
							select {
							case <-time.After(2 * time.Minute):
							case <-r.Context().Done():
								return
							}
							msg := `: ping`
							if scenario == "thinking-over-180s" {
								msg = `data: {"choices":[{"delta":{"reasoning_content":"hidden"}}]}`
							}
							if _, err := fmt.Fprint(wr, msg+"\n\n"); err != nil {
								return
							}
						}
						fmt.Fprint(wr, `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}`+"\n\n")
					}()
					return &http.Response{Body: rd, StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}}, nil
				})}
				mode := "stream"
				if scenario == "buffered" {
					mode = scenario
				}
				var got string
				start := time.Now()
				err := Run(t.Context(), client, model.ProtocolOpenAICompatible, "http://upstream.invalid", "test", Request{Model: "m"}, Plan{Wire: Chat, Mode: mode}, func(e Event) error { got += e.Text; return nil })
				switch scenario {
				case "thinking-over-180s":
					require.NoError(t, err)
					require.Equal(t, "ok", got)
					require.Equal(t, 8*time.Minute, time.Since(start))
				case "buffered":
					require.ErrorContains(t, err, "完整结果超时")
					require.Equal(t, 15*time.Minute, time.Since(start))
				default:
					require.Error(t, err)
					require.True(t, strings.Contains(err.Error(), "进展") || strings.Contains(err.Error(), "首个事件"))
					require.Equal(t, 5*time.Minute, time.Since(start))
				}
			})
		})
	}
}
