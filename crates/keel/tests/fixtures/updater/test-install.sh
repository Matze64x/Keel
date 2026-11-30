#!/bin/sh
# a stand-in for an app's -install.sh: leaves a copy of itself next to it
cp "$0" "$(dirname "$0")/installed.sh"
echo "Test app is installed."
