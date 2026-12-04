#pragma once

#include "bridge.hpp"

#include <optional>
#include <vector>

namespace proctor {

inline bool AllowedGuestProbe(std::string_view code) {
    return code == R"js(Boolean(document.querySelector('input[name="password"]')))js"
        || code == R"js(Boolean(document.querySelector('textarea,[contenteditable=true],[contenteditable=plaintext-only],.monaco-editor,.CodeMirror,.cm-editor,input[type=file],input[name^=answer]') || Array.from(document.querySelectorAll('form[action*=submit] input')).some(e => e.value !== e.defaultValue || e.checked !== e.defaultChecked)))js";
}

struct ContestResource {
    bool allowed = false;
    std::optional<HttpUrl> target;
};

struct ContestPolicy {
    std::string platform, origin, host, basePath, contestId, clientOrigin, backendOrigin;
    std::vector<std::string> externalLinks, blockedUrls;

    bool External() const;
    void SetBrowserRules(const Json& policy);
    bool IsBlocked(std::string_view url) const;
    bool OpensReference(std::string_view url) const;
    bool AllowsReferenceResource(std::string_view source, std::string_view url, std::string_view type, std::string_view method) const;
    std::string Home() const;
    bool Allows(std::string_view url, std::string_view type) const;
    ContestResource InspectResource(std::string_view url, std::string_view type, std::string_view method = {}) const;
    bool IsFile(std::string_view url) const;
    bool IsInlinePdf(std::string_view url) const;
    std::string RecordId(const HttpUrl& target) const;
    bool AllowsDownload(std::string_view source, std::string_view url) const;
};

ContestPolicy MakeContestPolicy(const Json& args);
bool ReferenceFile(std::string_view url);
std::string DownloadName(std::string_view name);

}  // namespace proctor
