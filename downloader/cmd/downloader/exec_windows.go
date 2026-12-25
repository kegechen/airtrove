//go:build windows

package main

import "errors"

func ensureWebseedRequestChunkSize() {}

func execReplace(_ string, _, _ []string) error {
	return errors.New("in-place exec restart is not supported on Windows")
}
