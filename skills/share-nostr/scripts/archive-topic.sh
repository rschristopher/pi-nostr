#!/bin/sh
# Archive a topic: update profile, block from relay, move directory.
# Usage: archive-topic.sh <topic>
set -eu

topic="$1"
if [ -z "$topic" ]; then
  echo "Usage: $0 <topic>"
  exit 1
fi

config_dir="${PI_NOSTR_HOME:-$HOME/.config/pi-nostr}"
topic_dir="$config_dir/topics/$topic"
config_file="$config_dir/config.json"
archived_dir="$config_dir/archived"

# Check that the topic exists.
if [ ! -d "$topic_dir" ]; then
  echo "Topic $topic does not exist in $config_dir/topics/"
  exit 1
fi

# Read the topic's pubkey from its key file.
key_file="$topic_dir/key"
if [ ! -f "$key_file" ]; then
  echo "Topic $topic has no key file"
  exit 1
fi

secret_hex=$(cat "$key_file")

# Derive the public key from the secret. We use a tiny Node script for this.
# Run it from the extension directory where nostr-tools is installed.
extension_dir="$HOME/.pi/agent/extensions/nostr-dm-topic-sync"
pubkey=$(cd "$extension_dir" && node -e "
const { getPublicKey } = require('nostr-tools');
const secret = '$secret_hex';
console.log(getPublicKey(Buffer.from(secret, 'hex')).toString('hex'));
" 2>/dev/null || echo "")

if [ -z "$pubkey" ]; then
  echo "Could not derive public key from secret"
  exit 1
fi

echo "Archiving topic: $topic"
echo "  pubkey: $pubkey"

# Step 1: Update the profile with archived display name and file cabinet photo.
# The name (@handle) stays as the topic, display_name gets [archived] prefix.
# The file cabinet emoji is 1f5c4.png.
profile_json=$(cat <<EOF
{
  "name": "$topic",
  "display_name": "[archived] $topic",
  "picture": "https://github.githubassets.com/images/icons/emoji/unicode/1f5c4.png"
}
EOF
)

# Write the archived profile temporarily, then publish it.
temp_profile="$topic_dir/profile.json"
cp "$temp_profile" "$temp_profile.backup" 2>/dev/null || true
echo "$profile_json" > "$temp_profile"

# Use the publisher binary to publish the archived profile.
publisher="${PI_NOSTR_HOME:-$HOME/.pi/agent/skills/share-nostr/bin/publish-nostr-topic}"
if [ ! -x "$publisher" ]; then
  publisher="$HOME/.pi/agent/skills/share-nostr/bin/publish-nostr-topic"
fi

if [ ! -x "$publisher" ]; then
  echo "Publisher binary not found at $publisher"
  exit 1
fi

"$publisher" --topic "$topic" --update-profile-only

# Restore the original profile.
if [ -f "$temp_profile.backup" ]; then
  mv "$temp_profile.backup" "$temp_profile"
else
  rm -f "$temp_profile"
fi

# Step 2: Remove the topic's pubkey from acceptedPubkeys in config.json.
# We use Node to safely edit the JSON.
node -e "
const fs = require('fs');
const path = '$config_file';
const pubkey = '$pubkey';
const config = JSON.parse(fs.readFileSync(path, 'utf8'));
config.acceptedPubkeys = config.acceptedPubkeys.filter(pk => pk !== pubkey);
fs.writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
"

echo "  removed from allowlist"

# Step 3: Move the topic directory to archived/ with a timestamp.
timestamp=$(date -u +%Y%m%d-%H%M%S)
archive_name="$topic-$timestamp"

mkdir -p "$archived_dir"
mv "$topic_dir" "$archived_dir/$archive_name"

echo "  moved to archived/$archive_name"

echo "Topic $topic archived."