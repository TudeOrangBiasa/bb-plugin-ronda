/**
 * Local-machine detection for enrolled hosts.
 *
 * The SDK `hosts.list()` Host shape exposes id, name, status, type,
 * machineProviderId and lifecycle, but no self/local marker, no hostname
 * and no OS. So "is this enrolled host the machine this server runs on" can
 * only be answered by heuristic, in priority order:
 *
 * 1. Hostname match: the enrolled name equals os.hostname(), or one is a
 *    prefix of the other (for example, an enrolled name of "local" for a
 *    host whose hostname is "demo-host"). Prefix matching requires the
 *    shorter string to be at least 4 characters, and the match must be
 *    unique across the list.
 * 2. Providerless uniqueness: exactly one host has machineProviderId null.
 *    The server machine is enrolled by the server itself and carries no
 *    machine provider; manually enrolled laptops carry "manual" and cloud
 *    hosts carry a provider id. This only fires when exactly one such host
 *    exists, so a second providerless host disables the signal.
 *
 * Fallibility: a remote host whose name is a >=4 char prefix of this
 * machine's hostname, or a second providerless enrollment, can misroute a
 * request to the local path (or disable the provider signal, leaving the
 * hostname path). There is no stronger signal in the SDK type today; if
 * bb adds a self marker, prefer it.
 */
import type { SamplingSource } from "./contract";

export interface HostIdentityLike {
  id: string;
  name: string;
  machineProviderId?: string | null;
}

function hostnameMatches(name: string, hostname: string): boolean {
  const wanted = name.trim().toLowerCase();
  const local = hostname.trim().toLowerCase();
  if (wanted === "" || local === "") return false;
  if (wanted === local) return true;
  const shorter = wanted.length < local.length ? wanted : local;
  if (shorter.length < 4) return false;
  return local.startsWith(wanted) || wanted.startsWith(local);
}

/** The host id of this server machine within `hosts`, or null when undetected. */
export function detectLocalHostId(
  hosts: readonly HostIdentityLike[],
  hostname: string,
): string | null {
  const byName = hosts.filter((host) => hostnameMatches(host.name, hostname));
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) return null;
  const providerless = hosts.filter(
    (host) => "machineProviderId" in host && host.machineProviderId === null,
  );
  if (providerless.length === 1) return providerless[0].id;
  return null;
}

/** True when `host` is the enrolled entry for this server machine. */
export function isLocalMachineHost(
  host: HostIdentityLike,
  hosts: readonly HostIdentityLike[],
  hostname: string,
): boolean {
  return detectLocalHostId(hosts, hostname) === host.id;
}

/**
 * Sampling source for the bb.host entry on this platform. The host entry
 * only attempts the Go binary on darwin; everywhere else it samples via
 * the TS core, so the label is platform-derived ("ts-linux" on linux,
 * never a hardcoded "ts-darwin"). Non-darwin, non-linux hosts are labelled
 * linux: the entry has no Go path there and the panel enum has no other
 * TS source.
 */
export function hostTsSamplingSource(platform: string): SamplingSource {
  return platform === "darwin" ? "ts-darwin" : "ts-linux";
}

export function hostGoSamplingSource(platform: string): SamplingSource {
  return platform === "darwin" ? "go-darwin" : "go-linux";
}
