#!/bin/sh
set -eu

capacity=${NATIVE_JUDGE_MAX_CONCURRENCY-4}
case "$capacity" in
    [1-9]|[12][0-9]|3[0-2]) ;;
    *)
        printf '%s\n' 'NATIVE_JUDGE_MAX_CONCURRENCY must be an integer between 1 and 32' >&2
        exit 1
        ;;
esac

if ! /usr/bin/clang-19 -std=c23 -dM -E -x c /dev/null | grep -qx '#define __STDC_VERSION__ 202311L' \
    || ! /usr/bin/g++-14 -std=c++23 -dM -E -x c++ /dev/null | grep -qx '#define __cplusplus 202302L' \
    || ! /usr/bin/pypy3 -c 'import sys; assert sys.implementation.name == "pypy" and sys.version_info.major == 3' \
    || ! /usr/bin/javac -version 2>&1 | grep -Eq '^javac 21(\.|$)' \
    || ! /usr/bin/java -version 2>&1 | grep -Eq '^openjdk version "21(\.|["-])'; then
    printf '%s\n' 'The sandbox requires Clang 19 (C23), GCC 14 (C++23), PyPy3 and OpenJDK 21' >&2
    exit 1
fi

exec /usr/local/bin/go-judge "$@" "-parallelism=$capacity"
