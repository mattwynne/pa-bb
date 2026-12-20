"""Fail publication for fixable HIGH/CRITICAL findings in a Trivy JSON report."""
import argparse
from collections import Counter
from datetime import date, datetime, timezone
import json
from pathlib import Path
import sys

SEVERITIES = {'UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'}

# Owner-approved temporary exception: no stable npm, BB or rclone release has these
# fixes yet. Remove each entry once its pin moves to a fixed release (npm with tar 8,
# rclone with x/net 0.64.0). From the expiry date (UTC) all of them block again.
EXCEPTIONS_EXPIRE = date(2027, 2, 15)
NPM_TAR = 'node_modules/npm/node_modules/tar/package.json'
EXCEPTIONS = {
    ('tar', '7.5.22'): (
        {f'CVE-2026-{number}' for number in (
            140118, 140119, 140229, 140230, 140231, 140234, 140235, 140236, 140238, 140239, 140240,
            140241, 140242, 140244, 140245, 140246, 140247, 140248, 140249, 140250, 140251, 140252)},
        {f'usr/local/lib/{NPM_TAR}', f'home/bb/.local/lib/node_modules/bb-app/{NPM_TAR}'}
        | {f'opt/pa-bb/plugins/{plugin}/{NPM_TAR}' for plugin in (
            'fastmail', 'google-workspace', 'icloud', 'obsidian', 'photos', 'xero')}),
    ('golang.org/x/net', 'v0.62.0'): (
        {'CVE-2026-97044', 'CVE-2026-97047'}, {'usr/local/bin/rclone'}),
}


def excepted(result, vulnerability, today):
    cves, locations = EXCEPTIONS.get(
        (vulnerability.get('PkgName'), vulnerability.get('InstalledVersion')), ((), ()))
    return (today < EXCEPTIONS_EXPIRE and vulnerability.get('VulnerabilityID') in cves
            and (vulnerability.get('PkgPath') or result.get('Target')) in locations)


def fixable_counts(report, today):
    if (not isinstance(report, dict) or report.get('SchemaVersion') != 2
            or not isinstance(report.get('Results'), list)):
        raise ValueError('Invalid Trivy report')
    counts, allowed = Counter(), 0
    for result in report['Results']:
        if not isinstance(result, dict):
            raise ValueError('Invalid Trivy result')
        vulnerabilities = result.get('Vulnerabilities')
        if vulnerabilities is None:
            continue
        if not isinstance(vulnerabilities, list):
            raise ValueError('Invalid vulnerability list')
        for vulnerability in vulnerabilities:
            if not isinstance(vulnerability, dict):
                raise ValueError('Invalid vulnerability')
            severity = vulnerability.get('Severity')
            fixed = vulnerability.get('FixedVersion', '')
            if not isinstance(severity, str) or severity not in SEVERITIES or not isinstance(fixed, str):
                raise ValueError('Invalid vulnerability fields')
            if severity in {'HIGH', 'CRITICAL'} and fixed.strip():
                if excepted(result, vulnerability, today):
                    allowed += 1
                else:
                    counts[severity] += 1
    return counts, allowed


def main(argv=None, today=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    args = parser.parse_args(argv)
    try:
        counts, allowed = fixable_counts(json.loads(args.report.read_text()),
                                         today or datetime.now(timezone.utc).date())
    except (OSError, UnicodeError, ValueError):
        print('Vulnerability gate failed: unreadable, malformed or unsupported Trivy report.', file=sys.stderr)
        return 1
    print(f"Fixable package findings: CRITICAL={counts['CRITICAL']}, HIGH={counts['HIGH']}.")
    if allowed:
        print(f'Allowed by the temporary exception until {EXCEPTIONS_EXPIRE}: {allowed}.')
    if counts:
        print('Publication blocked. Inspect the image-vulnerabilities artifact.', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
