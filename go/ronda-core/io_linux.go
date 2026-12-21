//go:build linux

package main

import "os"

// readIoCounters reads /proc/net/dev and /proc/diskstats (paths named by
// flags so tests can point at fixtures). A missing or unreadable file
// degrades to nulls for that source only; it must never fail the sample.
func readIoCounters(netDevPath, diskstatsPath string) *IoCounters {
	netText := ""
	if data, err := os.ReadFile(netDevPath); err == nil {
		netText = string(data)
	}
	diskText := ""
	if data, err := os.ReadFile(diskstatsPath); err == nil {
		diskText = string(data)
	}
	return ioCountersFromTexts(netText, diskText)
}
