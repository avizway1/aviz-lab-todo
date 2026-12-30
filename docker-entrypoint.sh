#!/bin/sh
# Starts the container in three steps:
#   1. fills the folder of the web pages, if it is empty
#   2. starts the API (Node.js) as the user nginx
#   3. starts nginx
# If one of the two programs stops, the container stops too. Then ECS or Docker
# starts a new one, and nobody gets error pages for ever.
set -eu

WEB_ROOT="${WEB_ROOT:-/usr/share/nginx/html}"
SITE_SRC="${SITE_SRC:-/opt/app/site}"
SEED_WEB_ROOT="${SEED_WEB_ROOT:-ifempty}"

log() { echo "[entrypoint] $*"; }

# SEED_WEB_ROOT says when the pages are copied from the image to the disk:
#   ifempty   only when the disk is empty. Pages changed on the disk stay
#   always    at every start. Take this when a new image brings new pages
#   never     you look after the disk yourself
seed_web_root() {
    mkdir -p "$WEB_ROOT"

    case "$SEED_WEB_ROOT" in
        never)
            log "SEED_WEB_ROOT=never - leaving $WEB_ROOT as it is"
            return
            ;;
        always)
            log "SEED_WEB_ROOT=always - copying the pages to $WEB_ROOT"
            ;;
        *)
            if [ -n "$(ls -A "$WEB_ROOT" 2>/dev/null || true)" ]; then
                log "$WEB_ROOT already has content - not touching it"
                return
            fi
            log "$WEB_ROOT is empty - seeding it from $SITE_SRC"
            ;;
    esac

    cp -R "$SITE_SRC/." "$WEB_ROOT/"

    # On EFS the access point already gives every file to the right user, and
    # this may be refused. It is needed for a normal Docker volume.
    chown -R nginx:nginx "$WEB_ROOT" 2>/dev/null || log "the owner of $WEB_ROOT stays as it is"
}

seed_web_root

log "starting the API as the user nginx"
su-exec nginx node /opt/app/server.js &
API_PID=$!

log "starting nginx"
"$@" &
NGINX_PID=$!

# First nginx, which finishes the open requests (QUIT), then the API behind it.
shutdown() {
    log "stop signal - finishing the open requests"
    kill -QUIT "$NGINX_PID" 2>/dev/null || true
    wait "$NGINX_PID" 2>/dev/null || true
    kill "$API_PID" 2>/dev/null || true
    wait "$API_PID" 2>/dev/null || true
    log "stopped"
    exit 0
}
trap shutdown TERM INT

while kill -0 "$API_PID" 2>/dev/null && kill -0 "$NGINX_PID" 2>/dev/null; do
    sleep 5 &
    wait $!          # a signal ends this wait at once
done

if kill -0 "$API_PID" 2>/dev/null; then
    log "nginx has stopped - stopping the container"
else
    log "the API has stopped - stopping the container"
fi
kill "$NGINX_PID" "$API_PID" 2>/dev/null || true
exit 1
