package main

// Phase 5 bandwidth counters (Linux sample assembly only; see io_linux.go
// for the file reads and io_other.go for the stub). Pure parsers over
// /proc/net/dev and /proc/diskstats content. Rates are NOT computed here:
// the TS store deltas successive counter readings (lib/store.ts), so the
// Go core only ever emits cumulative totals.

import (
	"regexp"
	"strconv"
	"strings"
)

// IoCounters mirrors lib/contract.ts ioCountersSchema. Each field is a
// pointer so an unavailable source reads null rather than a fabricated 0
// (a real zero counter is a valid reading and stays 0).
type IoCounters struct {
	DiskReadBytesTotal  *uint64 `json:"diskReadBytesTotal"`
	DiskWriteBytesTotal *uint64 `json:"diskWriteBytesTotal"`
	NetRxBytesTotal     *uint64 `json:"netRxBytesTotal"`
	NetTxBytesTotal     *uint64 `json:"netTxBytesTotal"`
}

// wholeDiskName matches whole disks only, never partitions: sdX/vdX with
// one or more trailing letters, nvmeXnY (no partition suffix like p2),
// mmcblkN. loop/ram devices never match.
var wholeDiskName = regexp.MustCompile(`^(sd[a-z]+|vd[a-z]+|nvme[0-9]+n[0-9]+|mmcblk[0-9]+)$`)

// parseNetDevTotals sums rx_bytes (data field 1) and tx_bytes (data
// field 9) over every interface except loopback. Malformed lines are
// skipped; ok is false when no usable interface line was found.
func parseNetDevTotals(text string) (rxBytes, txBytes uint64, ok bool) {
	for _, line := range strings.Split(text, "\n") {
		colon := strings.Index(line, ":")
		if colon < 0 {
			continue
		}
		iface := strings.TrimSpace(line[:colon])
		if iface == "" || iface == "lo" {
			continue
		}
		fields := strings.Fields(line[colon+1:])
		if len(fields) < 9 {
			continue
		}
		rx, errRx := strconv.ParseUint(fields[0], 10, 64)
		tx, errTx := strconv.ParseUint(fields[8], 10, 64)
		if errRx != nil || errTx != nil {
			continue
		}
		rxBytes += rx
		txBytes += tx
		ok = true
	}
	return rxBytes, txBytes, ok
}

// parseDiskstatsTotals sums sectors read (field 6) and sectors written
// (field 10) over whole disks only, converting 512-byte sectors to bytes.
// Partitions, loop and ram devices are excluded by wholeDiskName.
// Malformed lines are skipped; ok is false when no whole disk matched.
func parseDiskstatsTotals(text string) (readBytes, writeBytes uint64, ok bool) {
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		if !wholeDiskName.MatchString(fields[2]) {
			continue
		}
		sectorsRead, errRead := strconv.ParseUint(fields[5], 10, 64)
		sectorsWritten, errWrite := strconv.ParseUint(fields[9], 10, 64)
		if errRead != nil || errWrite != nil {
			continue
		}
		readBytes += sectorsRead * 512
		writeBytes += sectorsWritten * 512
		ok = true
	}
	return readBytes, writeBytes, ok
}

// ioCountersFromTexts folds the two file contents into one IoCounters.
// A source that parsed nothing leaves its pair null.
func ioCountersFromTexts(netDevText, diskstatsText string) *IoCounters {
	out := &IoCounters{}
	if readBytes, writeBytes, ok := parseDiskstatsTotals(diskstatsText); ok {
		r, w := readBytes, writeBytes
		out.DiskReadBytesTotal = &r
		out.DiskWriteBytesTotal = &w
	}
	if rxBytes, txBytes, ok := parseNetDevTotals(netDevText); ok {
		rx, tx := rxBytes, txBytes
		out.NetRxBytesTotal = &rx
		out.NetTxBytesTotal = &tx
	}
	return out
}
