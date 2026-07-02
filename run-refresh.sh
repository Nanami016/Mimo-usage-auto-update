#!/bin/bash

# MiMo Cookie Auto-Refresh Script
# This script is called by cron to refresh cookies daily

# Set working directory
cd /Users/kazami_kei/Downloads/Project/Mimo-usage-auto-update

# Log start time
echo "=== Refresh started at $(date) ===" >> logs/cron.log

# Run refresh script
/opt/homebrew/opt/node@22/bin/node src/refresh-cookie.js >> logs/cron.log 2>&1

# Log completion
echo "=== Refresh completed at $(date) ===" >> logs/cron.log
