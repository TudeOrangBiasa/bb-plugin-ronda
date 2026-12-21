//go:build linux

package main

import "syscall"

// statfsTotals reads one filesystem with the stdlib syscall package.
// Total is Blocks*Bsize; free is Bfree*Bsize (unprivileged free).
func statfsTotals(path string) (int64, int64, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, 0, err
	}
	bsize := int64(stat.Bsize)
	return int64(stat.Blocks) * bsize, int64(stat.Bfree) * bsize, nil
}

// readDisks samples paths via syscall.Statfs; see readDisksWith.
func readDisks(paths []string) []DiskSample {
	return readDisksWith(paths, statfsTotals)
}
