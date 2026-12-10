package server

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"media-workstage/internal/adapter"
	"media-workstage/internal/llm"
	"media-workstage/internal/model"

	"github.com/gin-gonic/gin"
)

type link42AssetRequest struct {
	ProjectID string `json:"project_id" binding:"required"`
	LocalPath string `json:"local_path" binding:"required"`
	Kind      string `json:"kind"`
}

// handleLink42Asset uploads one project file with the LINK42 provider's key and
// returns its asset:// reference. The card remembers that reference.
func (s *Server) handleLink42Asset(c *gin.Context) {
	var payload link42AssetRequest
	if err := c.ShouldBindJSON(&payload); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	stored := s.storedConfig()
	spec, ok := findProvider(stored, strings.ToLower(strings.TrimSpace(c.Param("id"))))
	if !ok || spec.Protocol != model.ProtocolLink42 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "服务商不是 LINK42"})
		return
	}
	baseURL, apiKey := ProviderCredentials(stored, spec.ID)
	if apiKey == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "服务商 " + providerName(spec, stored) + " 未配置 API Key"})
		return
	}
	if s.projects == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Project storage is not configured"})
		return
	}
	dir, err := s.projects.Dir(payload.ProjectID)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Unknown project: " + payload.ProjectID})
		return
	}
	refs := []model.ReferenceItem{{LocalPath: payload.LocalPath}}
	if err := s.resolveProjectReferences(payload.ProjectID, dir, refs); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	kind := payload.Kind
	if kind != "video" && kind != "audio" {
		kind = "image"
	}
	ad := adapter.NewLink42Adapter(adapter.ChannelConfig{ProviderID: spec.ID, BaseURL: baseURL, APIKey: apiKey})
	ref, err := ad.UploadFile(c.Request.Context(), refs[0].LocalPath, kind)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"reference": ref})
}

// link42TextImages turns a text card's pictures into asset:// references or https URLs.
// A local file is uploaded once per call when the card has not already remembered one.
func (s *Server) link42TextImages(ctx context.Context, baseURL, apiKey string, payload GenerateTextPayload) ([]string, error) {
	refs := payload.Images
	if len(refs) == 0 {
		return nil, nil
	}
	if len(refs) > llm.MaxImages {
		return nil, fmt.Errorf("文本模型一次最多带 %d 张图片", llm.MaxImages)
	}
	if payload.ProjectID != "" {
		if s.projects == nil {
			return nil, fmt.Errorf("Project storage is not configured")
		}
		dir, err := s.projects.Dir(payload.ProjectID)
		if err != nil {
			return nil, fmt.Errorf("Unknown project: %s", payload.ProjectID)
		}
		if err := s.resolveProjectReferences(payload.ProjectID, dir, refs); err != nil {
			return nil, err
		}
	}
	ad := adapter.NewLink42Adapter(adapter.ChannelConfig{ProviderID: payload.Provider, BaseURL: baseURL, APIKey: apiKey})
	images := make([]string, 0, len(refs))
	for _, ref := range refs {
		switch {
		case strings.HasPrefix(ref.URL, "asset://"), strings.HasPrefix(ref.URL, "https://"), strings.HasPrefix(ref.URL, "http://"):
			images = append(images, ref.URL)
		case ref.LocalPath != "":
			got, err := ad.UploadFile(ctx, ref.LocalPath, "image")
			if err != nil {
				return nil, err
			}
			images = append(images, got)
		default:
			return nil, fmt.Errorf("图片「%s」没有可用的地址", ref.Label)
		}
	}
	return images, nil
}
