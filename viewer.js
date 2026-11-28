(function () {
  'use strict';

  var API = 'https://api.github.com';
  var state = { files: [], mode: 'changes', view: 'studio', open: {}, reviewed: {}, reviewKey: null,
    pr: null, repoFile: null, commit: '', loadSeq: 0 };
  var VIEWS = { studio: 1, sidebyside: 1, text: 1 };

  // ---------- helpers ----------

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function setStatus(msg, isError) {
    var s = document.getElementById('status');
    if (!msg) { s.hidden = true; return; }
    s.hidden = false;
    s.textContent = msg;
    s.className = 'status' + (isError ? ' error' : '');
  }

  function parseXml(text) {
    return new DOMParser().parseFromString(text, 'application/xml');
  }

  function outlineOf(text) {
    if (text === null || text === undefined) return { lines: [], error: null };
    return XamlOutline.xamlToOutline(text, parseXml);
  }

  function isXaml(name) {
    return /\.xaml$/i.test(name);
  }

  function getToken() {
    return new Promise(function (resolve) {
      chrome.storage.local.get({ githubToken: '' }, function (v) { resolve(v.githubToken || ''); });
    });
  }

  // reviewed files: { [file name]: blob sha (true in local mode) }; a new sha means "changed since review"
  function loadReviewed(key) {
    return new Promise(function (resolve) {
      var q = {};
      q[key] = {};
      chrome.storage.local.get(q, function (v) { resolve(v[key] || {}); });
    });
  }

  function saveReviewed() {
    if (!state.reviewKey) return;
    var q = {};
    q[state.reviewKey] = state.reviewed;
    chrome.storage.local.set(q);
  }

  function isReviewed(f) {
    return state.reviewed[f.name] === (f.sha || true);
  }

  // ---------- GitHub API ----------

  function apiFetch(token, path, accept) {
    var headers = {
      'Accept': accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return fetch(API + path, { headers: headers }).then(function (res) {
      if (res.ok) return accept && accept.indexOf('raw') >= 0 ? res.text() : res.json();
      return res.text().then(function (body) {
        var hint = '';
        if (res.status === 404) hint = token
          ? 'Not found. Check that the token has access to this repository (Contents: Read, Pull requests: Read).'
          : 'Not found. If the repository is private, set a GitHub token in Options.';
        else if (res.status === 401) hint = 'Token is invalid or expired. Update it in Options.';
        else if (res.status === 403) hint = 'Forbidden or rate limited. Set a GitHub token in Options (no-token limit is 60 requests/hour).';
        var err = new Error('GitHub API ' + res.status + ' for ' + path + '\n' + hint + (body ? '\n\n' + body.slice(0, 300) : ''));
        err.status = res.status;
        throw err;
      });
    });
  }

  function encodePath(p) {
    return p.split('/').map(encodeURIComponent).join('/');
  }

  function fetchContent(token, repoFullName, path, ref) {
    return apiFetch(token, '/repos/' + repoFullName + '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(ref),
      'application/vnd.github.raw+json');
  }

  // paged list endpoint (100 per page, up to maxPages); pick extracts the array when the response is an object
  function fetchList(token, path, maxPages, pick) {
    var all = [];
    function page(n) {
      return apiFetch(token, path + (path.indexOf('?') >= 0 ? '&' : '?') + 'per_page=100&page=' + n).then(function (res) {
        var list = pick ? pick(res) : res;
        all = all.concat(list);
        if (list.length === 100 && n < maxPages) return page(n + 1);
        return all;
      });
    }
    return page(1);
  }

  function loadPullRequest(owner, repo, pr) {
    var token;
    var base = '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/pulls/' + encodeURIComponent(pr);
    setStatus('Loading pull request #' + pr + ' ...');
    state.reviewKey = 'reviewed:' + owner + '/' + repo + '#' + pr;
    return getToken().then(function (t) {
      token = t;
      return Promise.all([apiFetch(token, base), fetchList(token, base + '/commits', 3), loadReviewed(state.reviewKey)]);
    }).then(function (res) {
      state.pr = { token: token, base: base, owner: owner, repo: repo, info: res[0], commits: res[1] };
      state.reviewed = res[2];
      return loadChanges('');
    }).catch(function (err) {
      setStatus(err.message, true);
    });
  }

  // sha '' = the whole PR (base -> head); a commit sha = only that commit's changes (first parent -> commit)
  function loadChanges(sha) {
    var p = state.pr, info = p.info, token = p.token;
    var seq = ++state.loadSeq;
    var commit = p.commits.filter(function (c) { return c.sha === sha; })[0];
    var baseRepo = info.base.repo.full_name;
    var headRepo = info.head.repo ? info.head.repo.full_name : null;
    // PR commits (also from forks) are reachable through the base repository
    var r = commit
      ? { oldRepo: baseRepo, oldRef: commit.parents[0].sha, newRepo: baseRepo, newRef: commit.sha,
          files: fetchList(token, '/repos/' + baseRepo + '/commits/' + commit.sha, 30, function (c) { return c.files || []; }) }
      : { oldRepo: baseRepo, oldRef: info.base.sha, newRepo: headRepo, newRef: info.head.sha,
          files: fetchList(token, p.base + '/files', 30) };
    state.commit = sha;
    state.files = [];
    renderFiles();
    setStatus(commit ? 'Loading commit ' + sha.slice(0, 7) + ' ...' : 'Loading pull request changes ...');

    return r.files.then(function (files) {
      if (seq !== state.loadSeq) return;
      renderSummary(info, files, p.owner, p.repo);

      var xaml = files.filter(function (f) { return isXaml(f.filename) || (f.previous_filename && isXaml(f.previous_filename)); });
      if (xaml.length === 0) {
        setStatus(commit ? 'This commit has no .xaml changes.' : 'This pull request has no .xaml changes.');
        return;
      }
      setStatus('Loading ' + xaml.length + ' XAML file(s) ...');

      return Promise.all(xaml.map(function (f) { return loadXamlFile(token, f, r); })).then(function (loaded) {
        if (seq !== state.loadSeq) return;
        state.files = loaded;
        setStatus(null);
        renderFiles();
      });
    }).catch(function (err) {
      if (seq === state.loadSeq) setStatus(err.message, true);
    });
  }

  // f = a GitHub file entry ({ filename, previous_filename, status, sha }); r = { oldRepo, oldRef, newRepo, newRef }
  function loadXamlFile(token, f, r) {
    var oldPath = f.previous_filename || f.filename;
    var needOld = f.status !== 'added';
    var needNew = f.status !== 'removed';
    var pOld = needOld ? fetchContent(token, r.oldRepo, oldPath, r.oldRef) : Promise.resolve(null);
    var pNew = !needNew ? Promise.resolve(null)
      : r.newRepo ? fetchContent(token, r.newRepo, f.filename, r.newRef)
      : Promise.reject(new Error('Head repository is no longer available (deleted fork).'));
    return Promise.all([pOld, pNew]).then(function (texts) {
      return { name: f.filename, oldName: f.previous_filename || null, status: f.status, sha: f.sha, oldText: texts[0], newText: texts[1], error: null };
    }, function (err) {
      return { name: f.filename, oldName: f.previous_filename || null, status: f.status, sha: f.sha, oldText: null, newText: null, error: err.message };
    });
  }

  // ---------- repository file (github.com/<o>/<r>/blob/<ref>/<path>) ----------

  // blob = '<ref>/<path>' as in the URL; a ref may contain '/', so try the shortest ref first and move on while not found
  function loadRepoFile(owner, repo, blob) {
    var token;
    var full = encodeURIComponent(owner) + '/' + encodeURIComponent(repo);
    var parts = blob.split('/').map(decodeURIComponent);
    setStatus('Loading ' + parts[parts.length - 1] + ' ...');
    function tryRef(i) {
      var ref = parts.slice(0, i).join('/'), path = parts.slice(i).join('/');
      return fetchContent(token, full, path, ref).then(function (text) {
        return { ref: ref, path: path, text: text };
      }, function (err) {
        if (err.status === 404 && i < parts.length - 1) return tryRef(i + 1);
        throw err;
      });
    }
    return getToken().then(function (t) {
      token = t;
      return tryRef(1);
    }).then(function (file) {
      return fetchList(token, '/repos/' + full + '/commits?sha=' + encodeURIComponent(file.ref) + '&path=' + encodeURIComponent(file.path), 3)
        .then(function (commits) {
          state.repoFile = { token: token, full: full, owner: owner, repo: repo, ref: file.ref, path: file.path, text: file.text, commits: commits };
          return showRepoFile('');
        });
    }).catch(function (err) {
      setStatus(err.message, true);
    });
  }

  // sha '' = view the file at its ref (no diff); a commit sha = what that commit changed in this file
  function showRepoFile(sha) {
    var rf = state.repoFile;
    var seq = ++state.loadSeq;
    var commit = rf.commits.filter(function (c) { return c.sha === sha; })[0];
    state.commit = sha;
    state.files = [];
    renderRepoSummary();
    renderFiles();
    if (!commit) {
      // without a diff, "Changes only" would fold everything away
      state.mode = 'full';
      document.querySelector('input[name="mode"][value="full"]').checked = true;
      state.files = [{ name: rf.path, oldName: null, status: 'modified', sha: null, oldText: rf.text, newText: rf.text, error: null, viewOnly: true }];
      setStatus(null);
      renderFiles();
      return Promise.resolve();
    }
    setStatus('Loading commit ' + sha.slice(0, 7) + ' ...');
    return fetchList(rf.token, '/repos/' + rf.full + '/commits/' + sha, 30, function (c) { return c.files || []; }).then(function (files) {
      var f = files.filter(function (x) { return x.filename === rf.path; })[0];
      if (!f) throw new Error('This commit does not change ' + rf.path + '.');
      return loadXamlFile(rf.token, f, { oldRepo: rf.full, oldRef: commit.parents.length ? commit.parents[0].sha : null, newRepo: rf.full, newRef: sha });
    }).then(function (loaded) {
      if (seq !== state.loadSeq) return;
      state.files = [loaded];
      setStatus(null);
      renderFiles();
    }).catch(function (err) {
      if (seq === state.loadSeq) setStatus(err.message, true);
    });
  }

  function renderRepoSummary() {
    var rf = state.repoFile;
    var s = document.getElementById('summary');
    s.textContent = '';
    var h = el('h1');
    var a = el('a', 'link', rf.path);
    a.href = 'https://github.com/' + rf.full + '/blob/' + encodePath(rf.ref) + '/' + encodePath(rf.path);
    a.target = '_blank';
    h.appendChild(a);
    s.appendChild(h);
    s.appendChild(el('div', 'meta', rf.owner + '/' + rf.repo + '  ·  ' + rf.ref + '  ·  ' + rf.commits.length + ' commit(s) changed this file'));
    s.appendChild(commitPicker(rf.commits, 'None (view file)', false, showRepoFile));
    if (state.commit) s.appendChild(commitInfo(rf.commits, state.commit));
    document.title = 'XAML Diff · ' + rf.path.split('/').pop();
  }

  // ---------- rendering ----------

  function renderSummary(info, files, owner, repo) {
    var s = document.getElementById('summary');
    s.textContent = '';
    var h = el('h1');
    var a = el('a', 'link', info.title + ' #' + info.number);
    a.href = info.html_url;
    a.target = '_blank';
    h.appendChild(a);
    s.appendChild(h);
    s.appendChild(el('div', 'meta',
      owner + '/' + repo + '  ·  ' + info.base.ref + ' ← ' + info.head.label + '  ·  ' + files.length + ' file(s) changed'));
    s.appendChild(commitPicker(state.pr.commits, 'All commits (' + state.pr.commits.length + ')', true, loadChanges));
    s.appendChild(commitInfo(state.pr.commits, state.commit));
    var other = files.filter(function (f) { return !isXaml(f.filename); }).map(function (f) { return f.filename; });
    if (other.length) {
      s.appendChild(el('div', 'skipped', 'Not shown here (non-XAML, use GitHub diff): ' + other.join(', ')));
    }
    document.title = 'XAML Diff · ' + repo + ' #' + info.number;
  }

  // "Changes from" dropdown: the first option (value '') or one commit; PR commits are listed oldest first and numbered
  function commitPicker(commits, firstLabel, numbered, onChange) {
    var label = el('label', 'commit-pick', 'Changes from ');
    var sel = el('select');
    sel.appendChild(el('option', null, firstLabel)).value = '';
    commits.forEach(function (c, i) {
      var msg = c.commit.message.split('\n')[0];
      sel.appendChild(el('option', null, (numbered ? (i + 1) + '. ' : '') + c.sha.slice(0, 7) + '  ' + msg)).value = c.sha;
    });
    sel.value = state.commit;
    sel.addEventListener('change', function () { onChange(sel.value); });
    label.appendChild(sel);
    return label;
  }

  function commitMeta(c) {
    var who = c.commit.author ? c.commit.author.name : (c.author ? c.author.login : '');
    var when = c.commit.author && c.commit.author.date ? new Date(c.commit.author.date).toLocaleString() : '';
    return [who, when].filter(Boolean).join('  ·  ');
  }

  function shaLink(c) {
    var a = el('a', 'link sha', c.sha.slice(0, 7));
    a.href = c.html_url;
    a.target = '_blank';
    return a;
  }

  // commit message(s) above the diff: the full message of the selected commit, or one line per commit
  function commitInfo(commits, sha) {
    var c = commits.filter(function (x) { return x.sha === sha; })[0];
    if (c) {
      var box = el('div', 'commit-info');
      var head = el('div', 'commit-head');
      head.appendChild(shaLink(c));
      head.appendChild(el('span', 'muted', commitMeta(c)));
      box.appendChild(head);
      box.appendChild(el('pre', 'commit-msg', c.commit.message));
      return box;
    }
    var list = el('div', 'commit-list');
    commits.forEach(function (x) {
      var line = el('div', 'commit-line');
      line.appendChild(shaLink(x));
      line.appendChild(el('span', 'commit-title', x.commit.message.split('\n')[0]));
      line.appendChild(el('span', 'muted', commitMeta(x)));
      list.appendChild(line);
    });
    return list;
  }

  function classify(text) {
    if (/^\/\/ /.test(text)) return 'c-note';
    if (/^[A-Za-z_][\w.]*(<[^>]*>)? "/.test(text) || /^Workflow /.test(text)) return 'c-activity';
    if (/^[A-Za-z]+( \([^)]*\))?:$/.test(text)) return 'c-label';
    return '';
  }

  function indent(depth) {
    return new Array(depth + 1).join('    ');
  }

  function codeCell(line, parts) {
    var td = el('td', 'code');
    var span = el('span', classify(line.text));
    span.appendChild(document.createTextNode(indent(line.depth)));
    if (parts && parts[1]) {
      span.appendChild(document.createTextNode(parts[0]));
      span.appendChild(el('mark', null, parts[1]));
      span.appendChild(document.createTextNode(parts[2]));
    } else {
      span.appendChild(document.createTextNode(line.text));
    }
    td.appendChild(span);
    return td;
  }

  function row(type, aNo, bNo, line, parts) {
    var tr = el('tr', type === 'eq' ? '' : type);
    tr.appendChild(el('td', 'ln', aNo === null ? '' : String(aNo + 1)));
    tr.appendChild(el('td', 'ln', bNo === null ? '' : String(bNo + 1)));
    tr.appendChild(el('td', 'sign', type === 'ins' ? '+' : type === 'del' ? '−' : ''));
    tr.appendChild(codeCell(line, parts));
    return tr;
  }

  function sepRow(text) {
    var tr = el('tr', 'sep');
    var td = el('td', null, text);
    td.colSpan = 4;
    tr.appendChild(td);
    return tr;
  }

  // Fixed column widths: with table-layout:fixed the first row decides widths,
  // and a colspan separator row would otherwise split them evenly.
  function diffTable() {
    var table = el('table', 'diff');
    var cg = el('colgroup');
    ['col-ln', 'col-ln', 'col-sign', 'col-code'].forEach(function (c) { cg.appendChild(el('col', c)); });
    table.appendChild(cg);
    return table;
  }

  function renderDiffTable(oldLines, newLines, ops) {
    var table = diffTable();
    var tbody = el('tbody');
    table.appendChild(tbody);
    var hunks = XamlDiff.buildHunks(ops, state.mode === 'full' ? Infinity : 3);
    var prevEnd = 0;

    hunks.forEach(function (h) {
      if (h.start > prevEnd) tbody.appendChild(sepRow('⋯ ' + (h.start - prevEnd) + ' unchanged line(s)'));
      var i = h.start;
      while (i < h.end) {
        var op = ops[i];
        if (op.type === 'eq') {
          tbody.appendChild(row('eq', op.a, op.b, oldLines[op.a]));
          i++;
          continue;
        }
        // change block: dels then ins (diff.js reorders them); pair them for inline highlight
        var dels = [], ins = [];
        while (i < h.end && ops[i].type === 'del') dels.push(ops[i++]);
        while (i < h.end && ops[i].type === 'ins') ins.push(ops[i++]);
        var pairs = Math.min(dels.length, ins.length);
        var splits = [];
        for (var p = 0; p < pairs; p++) {
          var ol = oldLines[dels[p].a], nl = newLines[ins[p].b];
          splits.push(ol.depth === nl.depth ? XamlDiff.inlineSplit(ol.text, nl.text) : null);
        }
        dels.forEach(function (d, k) { tbody.appendChild(row('del', d.a, null, oldLines[d.a], splits[k] ? splits[k].old : null)); });
        ins.forEach(function (n, k) { tbody.appendChild(row('ins', null, n.b, newLines[n.b], splits[k] ? splits[k].new : null)); });
      }
      prevEnd = h.end;
    });
    if (hunks.length && prevEnd < ops.length) tbody.appendChild(sepRow('⋯ ' + (ops.length - prevEnd) + ' unchanged line(s)'));
    return table;
  }

  function renderFile(f) {
    var box = el('div', 'file' + (state.open[f.name] ? '' : ' collapsed'));
    var head = el('div', 'file-head');
    box.appendChild(head);
    head.appendChild(el('span', 'name', f.oldName && f.oldName !== f.name ? f.oldName + ' → ' + f.name : f.name));
    if (f.status && f.status !== 'modified') head.appendChild(el('span', 'badge ' + f.status, f.status));

    var body = el('div', 'file-body');
    box.appendChild(body);
    head.addEventListener('click', function () {
      if (document.fullscreenElement === box) return;
      state.open[f.name] = !box.classList.toggle('collapsed');
    });

    if (f.error) {
      body.appendChild(el('div', 'parse-error', f.error));
      return box;
    }

    if (state.view === 'studio' || state.view === 'sidebyside') {
      var v = state.view === 'studio'
        ? XamlStudio.render(f, parseXml, { mode: state.mode })
        : XamlVisual.render(f, state.mode, parseXml);
      if (v.counts && !f.viewOnly) {
        var c = v.counts;
        var parts = [];
        if (c.added) parts.push(['stat-add', c.added + ' added']);
        if (c.modified) parts.push(['stat-mod', c.modified + ' changed']);
        if (c.removed) parts.push(['stat-del', c.removed + ' removed']);
        if (c.moved) parts.push(['stat-mov', c.moved + ' moved']);
        if (!parts.length) parts.push(['muted', 'no logical change']);
        parts.forEach(function (p) { head.appendChild(el('span', p[0], p[1])); });
      }
      body.appendChild(v.element);
      return box;
    }

    var o = outlineOf(f.oldText);
    var n = outlineOf(f.newText);
    if (o.error || n.error) {
      body.appendChild(el('div', 'parse-error', (o.error ? 'Before: ' + o.error + '  ' : '') + (n.error ? 'After: ' + n.error : '')));
      return box;
    }

    var ops = XamlDiff.diffLines(o.lines, n.lines);
    var st = XamlDiff.stats(ops);
    if (!f.viewOnly) {
      head.appendChild(el('span', 'stat-add', '+' + st.added));
      head.appendChild(el('span', 'stat-del', '−' + st.removed));
    }

    if (st.added === 0 && st.removed === 0) {
      if (!f.viewOnly) body.appendChild(el('div', 'empty', 'No logical change (only designer layout / formatting changed).'));
      if (state.mode === 'full' || f.viewOnly) {
        // show the whole outline as unchanged lines
        var t = diffTable();
        var tb = el('tbody');
        t.appendChild(tb);
        ops.forEach(function (op) { tb.appendChild(row('eq', op.a, op.b, o.lines[op.a])); });
        body.appendChild(t);
      }
      return box;
    }

    body.appendChild(renderDiffTable(o.lines, n.lines, ops));
    return box;
  }

  function reviewToggle(f, box) {
    var label = el('label', 'review');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.checked = isReviewed(f);
    box.classList.toggle('reviewed', cb.checked);
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' Reviewed'));
    label.addEventListener('click', function (e) { e.stopPropagation(); });
    cb.addEventListener('change', function () {
      if (cb.checked) {
        state.reviewed[f.name] = f.sha || true;
        state.open[f.name] = false;
        box.classList.add('collapsed');
      } else {
        delete state.reviewed[f.name];
      }
      box.classList.toggle('reviewed', cb.checked);
      saveReviewed();
      renderProgress();
    });
    return label;
  }

  function fullscreenButton(box) {
    var b = el('button', 'fs-btn', '⛶ Full screen');
    b.type = 'button';
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      if (document.fullscreenElement === box) document.exitFullscreen();
      else box.requestFullscreen();
    });
    return b;
  }

  function renderProgress() {
    var p = document.getElementById('progress');
    var n = state.files.filter(isReviewed).length;
    p.hidden = !state.files.length || !!state.repoFile;
    p.textContent = 'Reviewed ' + n + ' / ' + state.files.length + ' files';
    p.classList.toggle('done', n === state.files.length);
  }

  function renderFiles() {
    var root = document.getElementById('files');
    root.textContent = '';
    state.files.forEach(function (f) {
      var box = renderFile(f);
      var head = box.firstChild;
      if (!state.repoFile) head.appendChild(reviewToggle(f, box));
      head.appendChild(fullscreenButton(box));
      root.appendChild(box);
    });
    renderProgress();
  }

  // ---------- local compare ----------

  function readFile(input) {
    var file = input.files && input.files[0];
    if (!file) return Promise.resolve(null);
    return file.text().then(function (t) { return { name: file.name, text: t }; });
  }

  function setupLocal() {
    document.getElementById('local').hidden = false;
    document.getElementById('summary').appendChild(el('div', 'meta',
      'Open a GitHub pull request page and click the "XAML Diff" button, or compare local files below.'));
    document.getElementById('btnCompare').addEventListener('click', function () {
      Promise.all([readFile(document.getElementById('fileOld')), readFile(document.getElementById('fileNew'))]).then(function (r) {
        var a = r[0], b = r[1];
        if (!a && !b) { setStatus('Pick at least one file.', true); return; }
        setStatus(null);
        var status = !a ? 'added' : !b ? 'removed' : 'modified';
        var name = a && b && a.name !== b.name ? a.name + ' → ' + b.name : (b || a).name;
        state.reviewed = {};
        state.files = [{ name: name, oldName: null, status: status, sha: null, oldText: a ? a.text : null, newText: b ? b.text : null, error: null }];
        renderFiles();
      });
    });
  }

  // ---------- init ----------

  document.addEventListener('fullscreenchange', function () {
    Array.prototype.forEach.call(document.querySelectorAll('.fs-btn'), function (b) {
      b.textContent = document.fullscreenElement === b.closest('.file') ? '✕ Exit full screen' : '⛶ Full screen';
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll('input[name="mode"]'), function (r) {
    r.addEventListener('change', function () {
      state.mode = r.value;
      if (state.files.length) renderFiles();
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll('input[name="view"]'), function (r) {
    r.addEventListener('change', function () {
      state.view = r.value;
      chrome.storage.local.set({ viewMode: r.value });
      if (state.files.length) renderFiles();
    });
  });

  // default page zoom 75%, applied once; afterwards Chrome remembers the user's own zoom for this origin
  chrome.storage.local.get({ zoomInit: false }, function (v) {
    if (v.zoomInit) return;
    chrome.tabs.getCurrent(function (tab) {
      if (!tab) return;
      chrome.tabs.setZoom(tab.id, 0.75, function () { chrome.storage.local.set({ zoomInit: true }); });
    });
  });

  // remember Visual / Text choice
  chrome.storage.local.get({ viewMode: 'studio' }, function (v) {
    state.view = VIEWS[v.viewMode] ? v.viewMode : 'studio';
    var r = document.querySelector('input[name="view"][value="' + state.view + '"]');
    if (r) r.checked = true;
    if (state.files.length) renderFiles();
  });

  var params = new URLSearchParams(location.search);
  if (params.get('owner') && params.get('repo') && params.get('pr')) {
    loadPullRequest(params.get('owner'), params.get('repo'), params.get('pr'));
  } else if (params.get('owner') && params.get('repo') && params.get('blob')) {
    loadRepoFile(params.get('owner'), params.get('repo'), params.get('blob'));
  } else {
    setupLocal();
  }
})();
