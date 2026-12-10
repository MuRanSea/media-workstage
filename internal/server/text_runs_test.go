package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"media-workstage/internal/model"

	"github.com/stretchr/testify/require"
)

func TestTextEndpointSelectsBufferedOrStreamWithoutRetry(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var data map[string]any
		json.NewDecoder(r.Body).Decode(&data)
		if data["stream"] == true {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Write([]byte("data: {\"choices\":[{\"delta\":{\"content\":\"半段\"}}]}\n\n"))
			return
		}
		w.Write([]byte(`{"choices":[{"message":{"content":"完整"},"finish_reason":"stop"}]}`))
	}))
	defer upstream.Close()
	srv, router := newProviderTestServer(t)
	for k, v := range map[string]string{"openai_models": `[{"type":"chat","id":"m"}]`, "openai_api_key": "test", "openai_base_url": upstream.URL} {
		require.NoError(t, srv.db.Create(&model.SystemConfig{Key: k, Value: v}).Error)
	}
	for i, mode := range []string{"auto", "stream", "buffered"} {
		b := []byte(`{"model":"m","provider":"openai","prompt":"test","text_options":{"protocol":"auto","mode":"` + mode + `"}}`)
		r := httptest.NewRequest("POST", "/api/llm/generate", bytes.NewReader(b))
		r.Header.Set("Content-Type", "application/json")
		r.Host = "localhost"
		r.Header.Set("Accept", "text/event-stream")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		require.Equal(t, 200, w.Code)
		var kinds []string
		var id string
		for _, line := range strings.Split(strings.TrimSpace(w.Body.String()), "\n\n") {
			var e struct {
				Type, Code string
				RunID      string `json:"run_id"`
				Plan       *struct{ Mode string }
			}
			require.NoError(t, json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &e))
			if id == "" {
				id = e.RunID
				require.NotEmpty(t, id)
				require.NotNil(t, e.Plan)
				if mode != "stream" {
					require.Equal(t, "buffered", e.Plan.Mode)
				}
			}
			require.Equal(t, id, e.RunID)
			kinds = append(kinds, e.Type)
			if e.Type == "error" {
				require.Equal(t, "stream_interrupted", e.Code)
			}
		}
		end := "completed"
		if mode == "stream" {
			end = "error"
		}
		require.Equal(t, []string{"started", "text_delta", end}, kinds)
		require.EqualValues(t, i+1, calls.Load())
	}
	w := postJSON(router, "/api/llm/generate", map[string]any{"provider": "openai", "model": "m", "prompt": "p", "text_options": map[string]string{"protocol": "responses", "effort": "high"}})
	require.Equal(t, 400, w.Code)
	require.EqualValues(t, 3, calls.Load())
}

func TestCatalogKeepsResponsesOnlyTextAndRejectsUndeclaredWires(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/media/v1/models":
			w.Write([]byte(`{"data":[]}`))
		case "/v1/models":
			w.Write([]byte(`{"data":[{"id":"only-responses","supported_endpoint_types":["openai-response"],"native_endpoint_types":["openai-response"]},{"id":"not-text","supported_endpoint_types":["openai"],"native_endpoint_types":null}]}`))
		default:
			t.Errorf("unexpected call: %s", r.URL.Path)
		}
	}))
	defer upstream.Close()
	srv, created, post := createHeighlinerProvider(t, upstream.URL)
	saved := post("/api/config", map[string]any{"provider": created.ID, "models": []map[string]any{{"id": "only-responses", "type": "chat", "text_overrides": map[string]any{"chat_completions": map[string]any{"stream": "yes"}}}}})
	require.Equal(t, 200, saved.Code, saved.Body.String())
	got := post("/api/config/models", map[string]string{"provider": created.ID})
	require.Equal(t, 200, got.Code, got.Body.String())
	require.Contains(t, got.Body.String(), "only-responses")
	require.NotContains(t, got.Body.String(), "not-text")
	stored := srv.storedConfig()
	spec, ok := findProvider(stored, created.ID)
	require.True(t, ok)
	view := resolveProvider(spec, stored)
	routes := view.TextRoutes["only-responses"]
	require.Len(t, routes, 1)
	require.EqualValues(t, "responses", routes[0].Wire)
	require.True(t, routes[0].Native)
	require.Equal(t, "unknown", routes[0].Stream)
}
