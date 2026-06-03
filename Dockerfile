FROM alpine:3.19

RUN apk add --no-cache \
    llvm15 \
    lld \
    gcc \
    musl-dev \
    curl-dev \
    libpq-dev \
    sqlite-dev \
    libpng-dev \
    libjpeg-turbo-dev \
    zlib-dev \
    openssl-dev \
    cJSON-dev \
    hiredis-dev \
    librdkafka-dev \
    cjson-dev \
    mariadb-dev \
    binutils

WORKDIR /work

COPY seccomp-profile.json /etc/seccomp/profile.json

ENTRYPOINT ["/work/program"]
