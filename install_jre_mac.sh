#!/bin/bash

OWNER="VyondRemastered"
REPO="font-libraries"
BRANCH="macOS"
FOLDER="jre/darwin"
OUT="./"

mkdir -p "$OUT"

curl -fsSL \
"https://api.github.com/repos/$OWNER/$REPO/git/trees/$BRANCH?recursive=1" |
grep -E "\"path\": \"$FOLDER/[^\"]+\"" |
cut -d'"' -f4 |
while IFS= read -r FILE; do

    mkdir -p "$OUT/$(dirname "$FILE")"

    curl -fsSL \
    "https://raw.githubusercontent.com/$OWNER/$REPO/$BRANCH/$FILE" \
    -o "$OUT/$FILE"

    echo "Downloaded: $FILE"

done

echo "Done → $OUT"