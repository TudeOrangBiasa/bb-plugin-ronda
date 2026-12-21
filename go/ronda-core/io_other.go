//go:build !linux

package main

// readIoCounters is Linux-only in this slice: the sample assembly never
// calls it off Linux, and the stub keeps the darwin cross-compile whole.
// Returning nil (omitted from JSON) is the darwin contract: no IO counters.
func readIoCounters(netDevPath, diskstatsPath string) *IoCounters {
	return nil
}
