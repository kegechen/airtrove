//go:build windows

package aria2

import "golang.org/x/sys/windows"

func DiskOf(dir string) (Disk, error) {
	pathPtr, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return Disk{}, err
	}
	var freeBytesAvailable, totalBytes, totalFreeBytes uint64
	if err := windows.GetDiskFreeSpaceEx(pathPtr, &freeBytesAvailable, &totalBytes, &totalFreeBytes); err != nil {
		return Disk{}, err
	}
	return Disk{Free: int64(freeBytesAvailable), Total: int64(totalBytes)}, nil
}
