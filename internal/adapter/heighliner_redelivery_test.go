package adapter

import (
	"github.com/stretchr/testify/require"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestHeighlinerDeliveryRedirectDoesNotForwardSignedLink(t *testing.T) {
	second := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("unexpected cross-origin request") }))
	defer second.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, second.URL+"/other", 302) }))
	defer first.Close()
	a := NewHeighlinerAdapter(ChannelConfig{BaseURL: first.URL, APIKey: "fixture", HTTPClient: first.Client()})
	err := a.DownloadAsset(t.Context(), first.URL+"/asset?sig=private-fixture", filepath.Join(t.TempDir(), "file"))
	require.Error(t, err)
	require.NotContains(t, err.Error(), "private-fixture")
}
