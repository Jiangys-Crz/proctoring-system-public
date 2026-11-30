#include "testlib.h"

#include <fstream>
#include <string>

// Match Hydro's traditional comparison while reporting through testlib.
// Strip trailing spaces, tabs and CR on each line. Ignore a suffix of
// completely empty lines, and accept a final line without a newline.
class OutputLines {
    std::ifstream stream;
    std::string pending;
    std::size_t emptyLines = 0;
    bool hasPending = false;

public:
    explicit OutputLines(const char* file) : stream(file, std::ios::binary) {
        if (!stream) quitf(_fail, "Cannot open an output file");
    }

    bool next(std::string& line) {
        if (!hasPending) {
            while (std::getline(stream, pending)) {
                if (pending.empty()) {
                    ++emptyLines;
                    continue;
                }
                const auto end = pending.find_last_not_of(" \t\r");
                pending.resize(end == std::string::npos ? 0 : end + 1);
                hasPending = true;
                break;
            }
        }
        if (stream.bad()) quitf(_fail, "Cannot read an output file");
        if (!hasPending) return false;
        if (emptyLines) {
            --emptyLines;
            line.clear();
        } else {
            line.swap(pending);
            hasPending = false;
        }
        return true;
    }
};

int main(int argc, char* argv[]) {
    setName("Hydro output comparison");
    registerTestlibCmd(argc, argv);
    OutputLines actual(argv[2]), expected(argv[3]);
    std::string actualLine, expectedLine;
    for (std::size_t number = 1;; ++number) {
        const bool hasActual = actual.next(actualLine);
        const bool hasExpected = expected.next(expectedLine);
        if (!hasActual && !hasExpected) {
            // The entire output was compared through the binary stream above.
            ouf.close();
            quitf(_ok, "%zu lines matched", number - 1);
        }
        if (hasActual != hasExpected || actualLine != expectedLine) {
            quitf(_wa, "Output differs on line %zu", number);
        }
    }
}
