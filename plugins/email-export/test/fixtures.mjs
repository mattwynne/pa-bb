export const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1ZkAAAAASUVORK5CYII=';
export const plain = [
  'From: =?ISO-8859-1?Q?Caf=E9?= <sender@example.test>',
  'To: Recipient <recipient@example.test>',
  'Subject: Synthetic subject for export',
  'Date: Mon, 01 Jun 2026 12:00:00 +0000',
  'Message-ID: <synthetic@example.test>',
];
export const bodyHtml = '<html><head><style>td { color:#25364a; padding:10px; } @import "https://tracker.example.test/css";</style></head>' +
  '<body><table><tr><td>Order 475</td><td>CAD 34.50</td></tr></table><p>Selected HTML branch</p>' +
  '<script>document.body.append("SCRIPT_SENTINEL");</script>' +
  '<img src="cid:logo%40test" srcset="https://tracker.example.test/pixel 2x" onload="document.body.append(&quot;EVENT_SENTINEL&quot;)">' +
  '<img src="file:///tmp/example-private-file" alt="Offline image">' +
  '<img src="https://tracker.example.test/pixel">' +
  '<img src="cid:unselected@test"><img src="data:image/png;base64,' + png + '">' +
  '<div style="background-image:url(file:///tmp/private);color:#f00">Layout sample</div>' +
  '<svg><text>SVG_SENTINEL</text></svg></body></html>';

export function original(kind = 'multipart') {
  if (kind === 'plaintext') return Buffer.from([...plain, 'Content-Type: text/plain; charset=ISO-8859-1',
    'Content-Transfer-Encoding: quoted-printable', '', 'Caf=E9 receipt CAD 34.50', ''].join('\r\n'));
  return Buffer.from([...plain,
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="mix"', '',
    '--mix', 'Content-Type: multipart/alternative; boundary="alt"', '',
    '--alt', 'Content-Type: text/plain; charset=ISO-8859-1', 'Content-Transfer-Encoding: quoted-printable', '',
    'Caf=E9 receipt CAD 34.50 in original plaintext', '',
    '--alt', 'Content-Type: multipart/related; boundary="old"', '',
    '--old', 'Content-Type: text/html', '', '<p>OLD_ALTERNATIVE</p>',
    '--old', 'Content-Type: image/png', 'Content-ID: <unselected@test>', 'Content-Transfer-Encoding: base64', '', png,
    '--old--',
    '--alt', 'Content-Type: multipart/related; boundary="new"; start="<root@test>"', '',
    '--new', 'Content-Type: image/png', 'Content-ID: <logo@test>', 'Content-Transfer-Encoding: base64', '', png,
    '--new', 'Content-Type: text/html; charset=utf-8', 'Content-ID: <root@test>', '', bodyHtml,
    '--new--', '--alt--', '--mix', 'Content-Type: text/html; name=foo.html',
    'Content-Disposition: attachment', '', '<p>ATTACHED_HTML</p>', '--mix--', '',
  ].join('\r\n'));
}
