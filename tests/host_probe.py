"""Compare this project's running endpoints with Compose, then test host access."""
import errno
import ipaddress
import json
import os
import socket
import subprocess
import sys


def check_addresses(config, service):
    container = f"{config['name']}-{service}-1"
    endpoints = json.loads(subprocess.check_output([
        "docker", "container", "inspect", "--format", "{{json .NetworkSettings.Networks}}", container
    ]))
    actual = {
        name: (ep["IPAddress"], ep["IPPrefixLen"], ep.get("Gateway") or None)
        for name, ep in endpoints.items()
    }
    expected = {}
    for name, endpoint in config["services"][service]["networks"].items():
        network = config["networks"][name]
        ipam, = network["ipam"]["config"]
        prefix = ipaddress.ip_network(ipam["subnet"]).prefixlen
        expected[network["name"]] = (endpoint["ipv4_address"], prefix, ipam.get("gateway"))
    if actual != expected:
        print(f"{service}_addresses exit=1 reason=address_mismatch expected={expected} actual={actual}")
        return False
    print(f"{service}_addresses exit=0 reason=fixed_addresses endpoints={actual}")
    return True


def connect_result(host, timeout=3):
    try:
        with socket.create_connection((host, 3128), timeout=timeout):
            return "reachable"
    except OSError as error:
        return errno.errorcode.get(error.errno, "timeout" if isinstance(error, TimeoutError) else "unknown")


def main(config):
    if sys.argv[1:] == ["--config-only"]:
        worker = config["services"]["worker"]
        expected = config["x-worker-bounds"]
        changed = [key for key, value in expected.items() if worker.get(key) != value]
        if changed:
            print("worker_bounds exit=1 reason=missing_or_changed keys=" + ",".join(changed))
            return 1
        print("worker_bounds exit=0 reason=verified")
        return 0

    worker_ok = check_addresses(config, "worker")
    proxy_ok = check_addresses(config, "proxy")
    if not (worker_ok and proxy_ok):
        return 1

    failed = False
    for host in ("127.0.0.1", "192.168.50.10", "::1"):
        result = connect_result(host)
        ok = result == "ECONNREFUSED" or (host == "::1" and result in ("EAFNOSUPPORT", "ENETUNREACH"))
        print(f"host_{host} exit={int(not ok)} reason={result}")
        failed |= not ok

    host = config["services"]["proxy"]["networks"]["outbound"]["ipv4_address"]
    # This case measures exposure before and after the independently managed
    # host firewall change. Report the TCP result separately from suite status.
    expected = os.environ.get("EXPECT_PROXY_OUTBOUND")
    route = subprocess.check_output(["ip", "-4", "route", "get", host], text=True)
    print("host_proxy_route", route.splitlines()[0])
    result = connect_result(host, timeout=10)
    status = {"reachable": 0, "ECONNREFUSED": 1, "timeout": 2, "ETIMEDOUT": 2}.get(result, 3)
    print(f"host_proxy_outbound exit={status} reason={result} address={host}:3128 "
          f"expected={expected or 'observe'}")
    if expected is not None:
        failed |= expected not in ("reachable", "ECONNREFUSED") or result != expected
    return int(failed or status == 3)


if __name__ == "__main__":
    sys.exit(main(json.load(sys.stdin)))
