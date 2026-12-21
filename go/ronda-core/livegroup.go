package main

// Live classify+attribute+group in a single spawn (`classify --group`).
//
// The shim sends the thread catalog it already caches (titles +
// pathsByThread) as one JSON object on stdin; this side reads live /proc
// exactly as plain classify does, attributes threadIds by path with the
// TypeScript attributeByPath semantics (server.ts:467-480), then runs the
// unmodified slice-2 grouping over the attributed rows and prints one JSON
// object carrying rows plus consumers/threads/byKind. Plain classify (no
// --group) is untouched.

import (
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
)

// threadPath is one entry of the stdin catalog's paths array, mirroring
// server.ts pathsByThread: {threadId, path}.
type threadPath struct {
	ThreadID string `json:"threadId"`
	Path     string `json:"path"`
}

// liveGroupConfig is the single stdin JSON object for `classify --group`:
// {"titles":{"<threadId>":"<title>"}, "paths":[{"threadId":"...","path":"..."}]}.
type liveGroupConfig struct {
	Titles map[string]string `json:"titles"`
	Paths  []threadPath      `json:"paths"`
}

// liveGroupOutput is the single stdout JSON object for `classify --group`.
// rows are the attributed classify rows (same ProcessRow shape as the
// classify processes array); consumers/threads/byKind are the group
// subcommand's output object fields, unchanged.
type liveGroupOutput struct {
	Source    string       `json:"source"`
	Count     int          `json:"count"`
	Rows      []ProcessRow `json:"rows"`
	Consumers []Consumer   `json:"consumers"`
	Threads   []Consumer   `json:"threads"`
	ByKind    []KindTotal  `json:"byKind"`
}

// utf16Len counts UTF-16 code units, the unit of JS String.length, so the
// length-descending path sort orders exactly as the TS sort does even for
// paths containing astral-plane characters (2 units each in JS, 4 bytes
// in UTF-8 here).
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// attributeByPath mirrors lib/procs.ts attributeByPath exactly: empty
// paths is a no-op returning the rows unchanged. An exact path claimed by
// more than one distinct threadId is ambiguous (many threads share one
// personal-workspace path) and is dropped entirely, so no row is captioned
// with an arbitrary thread. Among the surviving unique paths, length
// descending order (stable for equal lengths, so the earlier catalog
// entry wins a tie) means a unique nested path still beats a unique
// parent; each row that already carries a threadId is left untouched, and
// a row without one takes the threadId of the first surviving entry whose
// path is a substring of its command. The input slice is not mutated;
// matched rows are copies.
func attributeByPath(rows []ProcessRow, paths []threadPath) []ProcessRow {
	if len(paths) == 0 {
		return rows
	}
	ownersByPath := map[string]map[string]bool{}
	for _, p := range paths {
		owners := ownersByPath[p.Path]
		if owners == nil {
			owners = map[string]bool{}
			ownersByPath[p.Path] = owners
		}
		owners[p.ThreadID] = true
	}
	unique := make([]threadPath, 0, len(paths))
	for _, p := range paths {
		if len(ownersByPath[p.Path]) == 1 {
			unique = append(unique, p)
		}
	}
	if len(unique) == 0 {
		return rows
	}
	type scoredPath struct {
		entry  threadPath
		length int
	}
	scored := make([]scoredPath, len(unique))
	for i, p := range unique {
		scored[i] = scoredPath{entry: p, length: utf16Len(p.Path)}
	}
	sort.SliceStable(scored, func(i, j int) bool {
		return scored[i].length > scored[j].length
	})
	out := make([]ProcessRow, len(rows))
	copy(out, rows)
	for i := range out {
		if out[i].ThreadID != nil {
			continue
		}
		for _, cand := range scored {
			if strings.Contains(out[i].Command, cand.entry.Path) {
				id := cand.entry.ThreadID
				out[i].ThreadID = &id
				break
			}
		}
	}
	return out
}

// computeLiveGroup is the pure core of `classify --group`: attribute the
// rows, apply the same minRSS/top filtering and RSS ordering plain classify
// applies to its processes array, then group the surviving rows. Count
// mirrors classify's count (parsed rows before min/top filtering).
func computeLiveGroup(rows []ProcessRow, cfg liveGroupConfig, minRSS int64, topN int) liveGroupOutput {
	attributed := attributeByPath(rows, cfg.Paths)
	filtered := make([]ProcessRow, 0, len(attributed))
	for _, r := range attributed {
		if r.RSSBytes >= minRSS {
			filtered = append(filtered, r)
		}
	}
	sortByRSSDesc(filtered)
	if topN > 0 && len(filtered) > topN {
		filtered = filtered[:topN]
	}
	grouped := computeGroup(filtered, cfg.Titles, nil)
	return liveGroupOutput{
		Source:    "live",
		Count:     len(rows),
		Rows:      filtered,
		Consumers: grouped.Consumers,
		Threads:   grouped.Threads,
		ByKind:    grouped.ByKind,
	}
}

// readLiveGroupInput reads the stdin catalog with the same bound as the
// group subcommand stdin (groupStdinLimit), so a junk feed cannot grow
// allocation unbounded before parsing.
func readLiveGroupInput(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, groupStdinLimit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > groupStdinLimit {
		return nil, fmt.Errorf("classify --group: input exceeds %d byte limit", groupStdinLimit)
	}
	return data, nil
}

func decodeLiveGroupConfig(data []byte) (liveGroupConfig, error) {
	var cfg liveGroupConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return liveGroupConfig{}, fmt.Errorf("classify --group: bad input JSON: %w", err)
	}
	return cfg, nil
}

func readLiveGroupConfig(r io.Reader) (liveGroupConfig, error) {
	data, err := readLiveGroupInput(r)
	if err != nil {
		return liveGroupConfig{}, err
	}
	return decodeLiveGroupConfig(data)
}
