function normalizeCanonicalPath(value) {
  const normalized = String(value).replace(/\\/g, '/');
  const stripped = /^(?:[A-Za-z]:)?\/$/.test(normalized) ? normalized : normalized.replace(/\/+$/, '');
  const segments = stripped.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw new Error('Upload paths and input roots must be canonical absolute paths.');
  }
  return stripped;
}

function isAbsoluteCanonicalPath(value) {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value);
}

function isWithinInputRoot(file, root) {
  if (file === root) return false;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return file.startsWith(prefix);
}

export function validateUploadRequest(params = {}) {
  if (params.confirm !== true) {
    throw new Error('browser.upload requires explicit confirmation with confirm: true.');
  }
  if (!Array.isArray(params.files) || params.files.length < 1 || params.files.length > 20) {
    throw new Error('browser.upload requires between 1 and 20 files.');
  }
  if (!Array.isArray(params.input_roots) || params.input_roots.length === 0) {
    throw new Error('browser.upload requires at least one explicit input root.');
  }

  const roots = params.input_roots.map((root) => {
    const normalized = normalizeCanonicalPath(root);
    if (!isAbsoluteCanonicalPath(normalized)) throw new Error('Upload input roots must be absolute paths.');
    return normalized;
  });
  return params.files.map((file) => {
    if (typeof file !== 'string' || file.length > 4000) throw new Error('Invalid upload file path.');
    const normalized = normalizeCanonicalPath(file);
    if (!isAbsoluteCanonicalPath(normalized)) throw new Error('Upload file paths must be absolute paths.');
    if (!roots.some((root) => isWithinInputRoot(normalized, root))) {
      throw new Error('Upload file is outside the allowed input roots.');
    }
    return file;
  });
}
