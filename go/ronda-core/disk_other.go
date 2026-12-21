//go:build !linux

package main

// readDisks is Linux-only in this slice (darwin untouched): the sample
// assembly never calls it off Linux, and the stub keeps the darwin
// cross-compile whole.
func readDisks(paths []string) []DiskSample {
	return nil
}
