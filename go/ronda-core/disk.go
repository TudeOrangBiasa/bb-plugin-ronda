package main

// Phase 4 disk usage from statfs (Linux sample assembly only; see
// disk_linux.go for the syscall and disk_other.go for the stub).

import "math"

// defaultDiskPaths are the Phase 4 statfs targets: the root filesystem
// and the storage mount when present (skipped silently when missing).
// Declared here (untagged) so the darwin cross-compile keeps whole;
// only the Linux sample assembly reads disks.
var defaultDiskPaths = []string{"/", "/mnt/storage"}

// DiskSample mirrors lib/contract.ts diskSampleSchema. UsePercent is a
// pointer so a zero-total filesystem reads null rather than NaN.
type DiskSample struct {
	Path       string   `json:"path"`
	UsePercent *float64 `json:"usePercent"`
	TotalBytes int64    `json:"totalBytes"`
	FreeBytes  int64    `json:"freeBytes"`
}

// diskUsePercent is the pure arithmetic: 100*(1-free/total), guarded.
// Free above total (should not happen) clamps to total, so use is 0.
func diskUsePercent(totalBytes, freeBytes int64) *float64 {
	if totalBytes <= 0 {
		return nil
	}
	free := freeBytes
	if free < 0 {
		free = 0
	}
	if free > totalBytes {
		free = totalBytes
	}
	v := math.Round(100*(1-float64(free)/float64(totalBytes))*10) / 10
	return &v
}

type statfsFunc func(path string) (totalBytes, freeBytes int64, err error)

// readDisksWith samples each path through fn, skipping failures silently
// (a missing mount must never fail the memory sample).
func readDisksWith(paths []string, fn statfsFunc) []DiskSample {
	var out []DiskSample
	for _, path := range paths {
		total, free, err := fn(path)
		if err != nil {
			continue
		}
		out = append(out, DiskSample{
			Path:       path,
			UsePercent: diskUsePercent(total, free),
			TotalBytes: total,
			FreeBytes:  free,
		})
	}
	return out
}
