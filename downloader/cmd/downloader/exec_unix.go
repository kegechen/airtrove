//go:build !windows

package main

import (
	"fmt"
	"os"
	"syscall"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
)

func ensureWebseedRequestChunkSize() {
	if _, ok := os.LookupEnv(engine.WebseedRequestChunkSizeEnv); ok {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if err := syscall.Exec(exe, os.Args, engine.TorrentProcessEnv(os.Environ())); err != nil {
		fmt.Fprintln(os.Stderr, "cannot apply the webseed request size:", err)
	}
}

func execReplace(exe string, args, env []string) error {
	return syscall.Exec(exe, args, env)
}
