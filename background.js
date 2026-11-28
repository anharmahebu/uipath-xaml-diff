// Opens the viewer tab: for a GitHub PR, for a .xaml file in a repository, or in local-compare mode.

var PR_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;
var BLOB_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^?#]+\.xaml)(?:[?#]|$)/i;

function openViewer(params) {
  var qs = params ? '?' + new URLSearchParams(params).toString() : '';
  chrome.tabs.create({ url: chrome.runtime.getURL('viewer.html' + qs) });
}

chrome.runtime.onMessage.addListener(function (msg) {
  if (msg && msg.type === 'openViewer') {
    openViewer(msg.pr ? { owner: msg.owner, repo: msg.repo, pr: msg.pr } : { owner: msg.owner, repo: msg.repo, blob: msg.blob });
  }
});

// Toolbar icon: PR page -> that PR, .xaml file page -> that file, anywhere else -> local compare.
chrome.action.onClicked.addListener(function (tab) {
  var m = tab && tab.url ? tab.url.match(PR_RE) : null;
  var b = tab && tab.url ? tab.url.match(BLOB_RE) : null;
  if (m) openViewer({ owner: m[1], repo: m[2], pr: m[3] });
  else if (b) openViewer({ owner: b[1], repo: b[2], blob: b[3] });
  else openViewer(null);
});
