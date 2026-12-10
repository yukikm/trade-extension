"""Read-only Git and discussion indicators. Never emit matched text."""
import re

BASE58 = re.compile(r'(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,90}(?![A-Za-z0-9])')
ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
RULES = {
    'credential_marker': r'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|sk-(?:proj-|svcacct-)?|xox[baprs]-|CG-)[A-Za-z0-9_-]{18,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b',
    'named_credential': r'''(?i)(?:\b(?:authorization|(?:[a-z]+[_-])*(?:api[_-]?key|secret|password|invite[_-]?code|pairing[_-]?code|access[_-]?token))["']?\s*[:=]\s*["'](?:Bearer\s+)?[A-Za-z0-9_+/=-]{10,}|\bBearer\s+[A-Za-z0-9_.+/=-]{16,})''',
    'configured_secret': r'(?im)^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:API_KEY|PRIVATE_KEY|SECRET|PASSWORD|TOKEN|INVITE_CODE|PAIRING_CODE)[ \t]*=[ \t]*[A-Za-z0-9_+/=-]{12,}[ \t]*$',
    'possible_hex_private_key': r'(?i)\b0x[0-9a-f]{64}\b',
    'url_credential': r'(?i)(?:[?&](?:api[_-]?key|auth|invite[_-]?code|x-amz-signature)=[A-Za-z0-9%_.+/=-]{8,}|https?://[^/\s:@]+:[^/\s@]+@)',
    'possible_invite_43': r'(?<![A-Za-z0-9_-])(?:news_)?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])',
    'possible_evm_address': r'(?i)\b0x[0-9a-f]{40}\b',
    'named_account_or_order': r'''(?i)\b(?:account|wallet|owner|address|order[_-]?id|client[_-]?order[_-]?id|txid|signature|transaction[_-]?id)["']?\s*[:=]\s*["'][A-Za-z0-9._:/-]{3,}["']''',
    'private_key_array': r'\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]',
    'possible_email': r'(?i)[\w.+%-]+@[a-z0-9.-]+\.[a-z]{2,}',
    'external_or_inline_media': r'(?i)(?:data:(?:image|audio|video|application/(?:zip|pdf))[^,]*,|github\.com/user-attachments/|user-images\.githubusercontent\.com/)',
}
RULES = {name: re.compile(pattern) for name, pattern in RULES.items()}


def chain_address(token):
    value = 0
    for char in token:
        value = value * 58 + ALPHABET.index(char)
    length = (value.bit_length() + 7) // 8 + len(token) - len(token.lstrip('1'))
    return length in (32, 64)


def indicators(text):
    hits = {name for name, pattern in RULES.items() if pattern.search(text)}
    if any(chain_address(token) for token in BASE58.findall(text)):
        hits.add('possible_solana_address_or_signature')
    if text.startswith('version https://git-lfs.github.com/spec/v1'):
        hits.add('external_lfs_pointer')
    return hits
