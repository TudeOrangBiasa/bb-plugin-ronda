package main

// Darwin live process read: exec `/bin/ps -eo pid,ppid,rss,comm,args` and
// feed the existing primary-format ps parser (procs.go parsePs), which is
// the same shape `classify --stdin` already accepts. The one darwin
// adjustment (renameDarwinPsRows) mirrors TS readProcesses in
// lib/procs.ts: macOS truncates the comm column (often to a bare path
// fragment like "/System/Library/"), so the name is re-derived from the
// full args via processName and the kind reclassified, exactly as the TS
// path does from its `command` column. Thread-id and port extraction
// already run over the full command inside parsePs.
//
// On linux this file is inert: nothing calls it there.

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

// renameDarwinPsRows re-derives name/kind from the full command, mirroring
// lib/procs.ts readProcesses (processName + classify over `command`).
func renameDarwinPsRows(rows []ProcessRow) []ProcessRow {
	out := make([]ProcessRow, len(rows))
	copy(out, rows)
	for i := range out {
		if strings.TrimSpace(out[i].Command) == "" {
			continue
		}
		out[i].Name = processName(out[i].Command)
		out[i].Kind = classifyKind(out[i].Command, out[i].Name)
	}
	return out
}

// parseDarwinPsText is the pure core of the darwin live read: primary ps
// format in, renamed rows out. Tested on linux with a macOS-shaped fixture.
func parseDarwinPsText(text string) ([]ProcessRow, error) {
	rows, err := parsePs(strings.NewReader(text))
	if err != nil {
		return nil, err
	}
	return renameDarwinPsRows(rows), nil
}

// readLiveDarwinPs execs the system ps on darwin. Read-only.
func readLiveDarwinPs() ([]ProcessRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-eo", "pid,ppid,rss,comm,args").Output()
	if err != nil {
		return nil, err
	}
	return parseDarwinPsText(string(out))
}
