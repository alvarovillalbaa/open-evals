ARG ALPINE_IMAGE=docker.io/library/alpine:3.23.8@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
FROM ${ALPINE_IMAGE} AS runtime

ARG RELEASE_MANIFEST_SHA256
ENV LC_ALL=C \
    OPEN_EVALS_PYTHON=/opt/open-evals-engine/bin/python \
    PYTHONDONTWRITEBYTECODE=1

RUN --network=none --mount=type=bind,from=release,target=/release \
    set -eu; \
    cd /release; \
    printf '%s  SHA256SUMS\n' "$RELEASE_MANIFEST_SHA256" | sha256sum -c -; \
    set -- wheel/*.whl; \
    test "$#" -eq 1; \
    test -f "$1"; \
    sha256sum open-evals-workers.tar.gz engine-pin.json "$1" apks/*.apk | cmp - SHA256SUMS; \
    apk add --no-network --no-cache --force-non-repository --repositories-file /dev/null /release/apks/*.apk; \
    python3 -I -B -m venv --without-pip /opt/open-evals-engine; \
    python3 -I -B -m pip --python "$OPEN_EVALS_PYTHON" --isolated --disable-pip-version-check \
        --no-cache-dir install --no-index --no-deps --no-compile "/release/$1"; \
    mkdir /opt/open-evals; \
    tar -xzf open-evals-workers.tar.gz --strip-components=1 -C /opt/open-evals; \
    install -m 0444 engine-pin.json /opt/open-evals-engine.pin.json; \
    cd /opt/open-evals; \
    sha256sum -c SHA256SUMS; \
    "$OPEN_EVALS_PYTHON" -I -B -m open_evals_engine distribution-attest \
        /opt/open-evals-engine.pin.json --require-wheel-receipt

LABEL org.opencontainers.image.source="https://github.com/alvarovillalbaa/open-evals"
WORKDIR /opt/open-evals
USER 65532:65532

FROM runtime AS engine
ENTRYPOINT ["/opt/open-evals-engine/bin/python", "-P", "-B", "-m", "open_evals_engine", "serve", "--distribution-pin", "/opt/open-evals-engine.pin.json"]

FROM runtime AS system
ENTRYPOINT ["node", "/opt/open-evals/apps/cli/bin/open-evals.mjs", "system", "serve", "--distribution-pin", "/opt/open-evals-engine.pin.json"]
