//go:build windows

package main

import (
	"errors"
	"net/http"
	"os"
	"strings"
)

func ensureWebseedRequestChunkSize() {}

func execReplace(_ string, _, _ []string) error {
	return errors.New("in-place exec restart is not supported on Windows")
}

type hostRewriteTransport struct {
	base       http.RoundTripper
	originHost string
	proxyHost  string
}

func (t *hostRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if strings.EqualFold(req.URL.Host, t.originHost) {
		cloned := req.Clone(req.Context())
		cloned.URL.Host = t.proxyHost
		cloned.Host = t.proxyHost
		return t.base.RoundTrip(cloned)
	}
	return t.base.RoundTrip(req)
}

func init() {
	originHost := strings.TrimSpace(os.Getenv("AIRTROVE_ORIGIN_HOST"))
	proxyHost := strings.TrimSpace(os.Getenv("AIRTROVE_PROXY_HOST"))
	if originHost != "" && proxyHost != "" {
		http.DefaultTransport = &hostRewriteTransport{
			base:       http.DefaultTransport,
			originHost: originHost,
			proxyHost:  proxyHost,
		}
	}
}

