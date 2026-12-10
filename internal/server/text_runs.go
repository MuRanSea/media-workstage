package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"media-workstage/internal/llm"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type textCatalogCache struct {
	Base   string
	Models map[string][]llm.Route
}

func textRoutes(spec providerSpec, stored map[string]string, base string, models []boundModel) map[string][]llm.Route {
	var cache textCatalogCache
	_ = json.Unmarshal([]byte(stored[spec.ID+"_text_catalog"]), &cache)
	if cache.Base != strings.TrimRight(base, "/") {
		cache.Models = nil
	}
	out := map[string][]llm.Route{}
	for _, m := range models {
		if m.Type == "chat" {
			if cache.Models != nil && len(cache.Models[m.ID]) == 0 {
				out[m.ID] = []llm.Route{}
				continue
			}
			out[m.ID] = llm.Routes(spec.Protocol, base, m.ID, cache.Models[m.ID], m.TextOverrides)
		}
	}
	return out
}

// Never forward API keys on redirects. Reference image GETs carry no credentials.
var textClient = &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
	if req.Method != "GET" || len(via) >= 5 || via[0].Method != "GET" {
		return http.ErrUseLastResponse
	}
	return validateBaseURL(req.URL.String())
}}

func (s *Server) runText(c *gin.Context, stored map[string]string, spec providerSpec, base, key string, payload GenerateTextPayload, images []string) {
	req := llm.Request{Model: payload.Model, Prompt: payload.Prompt, System: payload.System, Images: images}
	events := strings.Contains(c.GetHeader("Accept"), "text/event-stream")
	if !events && payload.Options == nil {
		client := *textClient
		client.Timeout = 15 * time.Minute
		text, err := llm.Generate(c.Request.Context(), &client, spec.Protocol, base, key, req)
		if err != nil {
			c.JSON(502, gin.H{"error": err.Error()})
			return
		}
		c.JSON(200, gin.H{"text": text})
		return
	}
	var choice llm.Choice
	if payload.Options != nil {
		choice = *payload.Options
	}
	routes := textRoutes(spec, stored, base, boundModels(spec, stored))[payload.Model]
	if len(routes) == 0 {
		c.JSON(400, gin.H{"error": "此文本模型未绑定，请刷新模型或重新选择"})
		return
	}
	plan, err := llm.Resolve(spec.Protocol, routes, choice, len(images) > 0)
	if err != nil {
		c.JSON(400, gin.H{"error": err.Error()})
		return
	}
	id := uuid.NewString()
	var text strings.Builder
	started := false
	write := func(v any) error {
		raw, err := json.Marshal(v)
		if err != nil {
			return err
		}
		if _, err = fmt.Fprintf(c.Writer, "data: %s\n\n", raw); err != nil {
			return err
		}
		c.Writer.Flush()
		return nil
	}
	err = llm.Run(c.Request.Context(), textClient, spec.Protocol, base, key, req, plan, func(e llm.Event) error {
		if !events {
			if e.Kind == "text_delta" {
				text.WriteString(e.Text)
			}
			return nil
		}
		if !started {
			c.Header("Content-Type", "text/event-stream; charset=utf-8")
			c.Header("Cache-Control", "no-cache, no-transform")
			c.Header("X-Accel-Buffering", "no")
			started = true
		}
		var actual *llm.Plan
		if e.Kind == "started" {
			actual = &plan
		}
		return write(struct {
			llm.Event
			RunID string    `json:"run_id"`
			Plan  *llm.Plan `json:"plan,omitempty"`
		}{e, id, actual})
	})
	if err != nil {
		if c.Request.Context().Err() != nil {
			return
		}
		code := "upstream_error"
		var failure *llm.Failure
		if errors.As(err, &failure) {
			code = failure.Code
		}
		v := gin.H{"type": "error", "error": err.Error(), "code": code, "run_id": id}
		if failure != nil && failure.RequestID != "" {
			v["request_id"] = failure.RequestID
		}
		if started {
			_ = write(v)
		} else {
			c.JSON(http.StatusBadGateway, v)
		}
		return
	}
	if !events {
		c.JSON(200, gin.H{"text": text.String(), "plan": plan})
	}
}
