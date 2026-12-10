package adapter

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"media-workstage/internal/model"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLink42Families(t *testing.T) {
	assert.Equal(t, "v25", Link42VideoFamily("dreamina-seedance-2-5-260628"))
	assert.Equal(t, "v25", Link42VideoFamily("seedance-2-5"))
	assert.Equal(t, "fast", Link42VideoFamily("dreamina-seedance-2-0-fast-260128"))
	assert.Equal(t, "mini", Link42VideoFamily("seedance-2-0-mini"))
	assert.Equal(t, "v20", Link42VideoFamily("seedance-2"))
	assert.Equal(t, "v1", Link42VideoFamily("seedance-1-5-pro-251215"))
	assert.Equal(t, "", Link42VideoFamily("glm-5.2"))
	assert.True(t, Link42SupportsAudio("seedance-1-5-pro-251215"))
	assert.False(t, Link42SupportsAudio("seedance-1-0-pro-fast-251015"))
	assert.Equal(t, "v55", Link42ImageFamily("doubao-seedream-5-5"))
	assert.Equal(t, "lite", Link42ImageFamily("doubao-seedream-5-0-lite"))
	assert.Equal(t, "pro", Link42ImageFamily("dola-seedream-5-0-pro"))
	assert.Equal(t, "video", Link42ModelType("seedance-2"))
	assert.Equal(t, "image", Link42ModelType("dola-seedream-5-0-lite"))
	assert.Equal(t, "", Link42ModelType("glm-5.2"))
}

func TestLink42Video_FramesAndEditAndV1(t *testing.T) {
	var got []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		got = append(got, body)
		assert.Equal(t, "Bearer sk", r.Header.Get("Authorization"))
		assert.Equal(t, "task-1", r.Header.Get("Idempotency-Key"))
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "vid-1", "status": "queued"})
	}))
	defer srv.Close()
	a := NewLink42Adapter(ChannelConfig{BaseURL: srv.URL, APIKey: "sk", HTTPClient: srv.Client()})

	_, err := a.SubmitTask(context.Background(), &model.MediaTask{
		ID: "task-1", TaskType: "video_generation", TaskMode: "link42_frames", Model: "seedance-2-5",
		Prompt: "雨", ParamsJSON: `{"resolution":"720p","duration":5,"ratio":"16:9","generate_audio":true}`,
	})
	require.NoError(t, err)
	assert.Equal(t, "adaptive", got[0]["ratio"])
	assert.Equal(t, true, got[0]["generate_audio"])
	assert.NotContains(t, got[0], "mode")

	got = nil
	_, err = a.SubmitTask(context.Background(), &model.MediaTask{
		ID: "task-1", TaskType: "video_generation", TaskMode: "link42_edit", Model: "seedance-2-5",
		Prompt: "改", ParamsJSON: `{"resolution":"720p","duration":5,"ratio":"16:9","generate_audio":false,"reference_assets":[{"role":"reference_video","url":"asset://9"}]}`,
	})
	require.NoError(t, err)
	assert.Equal(t, "omni_edit", got[0]["mode"])
	assert.Equal(t, float64(-1), got[0]["duration"])
	assert.Equal(t, "adaptive", got[0]["ratio"])

	got = nil
	_, err = a.SubmitTask(context.Background(), &model.MediaTask{
		ID: "task-1", TaskType: "video_generation", TaskMode: "link42_v1", Model: "seedance-1-0-pro-fast-251015",
		Prompt: "街", ParamsJSON: `{"resolution":"720p","duration":5}`,
	})
	require.NoError(t, err)
	content := got[0]["content"].([]any)
	text := content[0].(map[string]any)["text"].(string)
	assert.Contains(t, text, "--resolution 720p")
	assert.Contains(t, text, "--duration 5")
	assert.NotContains(t, got[0], "generate_audio")
	assert.NotContains(t, got[0], "ratio")
}

func TestLink42Video_PollWaitsForStorageThenFallsBack(t *testing.T) {
	step := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		step++
		switch step {
		case 1:
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "local_queued"})
		case 2:
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "succeeded", "storage_status": "pending"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]string{
				"status": "succeeded", "storage_status": "failed", "provider_url": "https://vendor.example/v.mp4",
			})
		}
	}))
	defer srv.Close()
	a := NewLink42Adapter(ChannelConfig{BaseURL: srv.URL, APIKey: "sk", HTTPClient: srv.Client()})
	task := &model.MediaTask{ID: "t", TaskType: "video_generation", ProviderTaskID: "vid", Model: "seedance-2"}
	res, err := a.PollTask(context.Background(), task)
	require.NoError(t, err)
	assert.Equal(t, model.TaskStatusRunning, res.Status)
	res, err = a.PollTask(context.Background(), task)
	require.NoError(t, err)
	assert.Equal(t, model.TaskStatusRunning, res.Status)
	res, err = a.PollTask(context.Background(), task)
	require.NoError(t, err)
	assert.Equal(t, model.TaskStatusSucceeded, res.Status)
	assert.Equal(t, "https://vendor.example/v.mp4", res.ResultURL)
}

func TestLink42Image_AsyncAndAssetUpload(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "ref.png")
	require.NoError(t, os.WriteFile(file, []byte("png"), 0o644))
	var putAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/images/generations/async":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "imgtask_1"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/images/tasks/imgtask_1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "succeeded",
				"result": map[string]any{"data": []map[string]string{{"url": "https://cdn.example/a.png"}}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/assets":
			assert.NotEmpty(t, r.Header.Get("Idempotency-Key"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_id": "upl",
				"upload":    map[string]any{"url": "http://" + r.Host + "/put", "headers": map[string]string{"Content-Type": "image/png"}},
				"asset":     map[string]any{"id": 7, "reference": "asset://7"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/put":
			putAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/assets/uploads/upl/complete":
			_ = json.NewEncoder(w).Encode(map[string]any{"upload_status": "active", "reference": "asset://7"})
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	a := NewLink42Adapter(ChannelConfig{BaseURL: srv.URL, APIKey: "sk", HTTPClient: srv.Client()})
	id, err := a.SubmitTask(context.Background(), &model.MediaTask{
		ID: "img", TaskType: "image_generation", Model: "doubao-seedream-5-5", Prompt: "杯",
		ParamsJSON: `{"size":"2K","n":1,"reference_assets":[{"role":"reference_image","local_path":"` + filepath.ToSlash(file) + `"}]}`,
	})
	require.NoError(t, err)
	assert.Equal(t, "imgtask_1", id)
	res, err := a.PollTask(context.Background(), &model.MediaTask{ID: "img", TaskType: "image_generation", ProviderTaskID: id})
	require.NoError(t, err)
	assert.Equal(t, model.TaskStatusSucceeded, res.Status)
	assert.Equal(t, "https://cdn.example/a.png", res.Assets[0].RemoteURL)

	ref, err := a.UploadFile(context.Background(), file, "image")
	require.NoError(t, err)
	assert.Equal(t, "asset://7", ref)
	assert.Empty(t, putAuth)
}
