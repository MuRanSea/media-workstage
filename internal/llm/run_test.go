package llm

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"media-workstage/internal/model"
)

func TestStreamDeliversVisibleTextBeforeFinish(t *testing.T) {
	release := make(chan struct{})
	first := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"<thi\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"nk>secret</think>首段\"}}]}\n\n")
		w.(http.Flusher).Flush()
		<-release
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	defer srv.Close()
	defer close(release)
	done := make(chan error, 1)
	go func() {
		done <- Run(context.Background(), srv.Client(), model.ProtocolOpenAICompatible, srv.URL, "k", Request{Model: "m", Prompt: "p"}, Plan{Wire: Chat, Mode: "stream"}, func(e Event) error {
			if e.Kind == "text_delta" {
				first <- e.Text
			}
			return nil
		})
	}()
	select {
	case v := <-first:
		if v != "首段" {
			t.Fatal(v)
		}
	case err := <-done:
		t.Fatalf("ended before first delta: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("first delta was buffered")
	}
}

func TestAbortingReaderCancelsUpstream(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	closed := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"part\"}}]}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(closed)
	}))
	defer srv.Close()
	err := Run(ctx, srv.Client(), model.ProtocolOpenAICompatible, srv.URL, "k", Request{Model: "m"}, Plan{Wire: Chat, Mode: "stream"}, func(e Event) error {
		if e.Kind == "text_delta" {
			cancel()
		}
		return nil
	})
	if err != context.Canceled {
		t.Fatalf("expected cancellation, got %v", err)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("upstream was not cancelled")
	}
}
