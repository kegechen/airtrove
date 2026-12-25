//go:build !windows

package aria2

import "golang.org/x/sys/unix"

func DiskOf(dir string) (Disk, error) {
	var fs unix.Statfs_t
	if err := unix.Statfs(dir, &fs); err != nil {
		return Disk{}, err
	}
	block := int64(fs.Bsize)
	return Disk{Free: int64(fs.Bavail) * block, Total: int64(fs.Blocks) * block}, nil
}
