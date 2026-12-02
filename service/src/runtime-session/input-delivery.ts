import type * as t from '../types';
import type { SandboxInputDeliveryRef } from '../sandbox-backend/types';
import { inputCacheKey } from './files';
import { payloadRemoteMountFiles } from '../service/remote-mounts';

function isFileRef(file: t.PayloadBody['files'][number]): file is t.PayloadFileRef {
  return 'id' in file && typeof file.id === 'string';
}

/**
 * Joins the authorized payload to its sandbox-visible counterpart by position.
 * Hardened egress preserves file ordering while replacing ref identifiers with
 * per-grant handles. The returned raw refs never cross the sandbox boundary;
 * only the stable digest is added to the manifest-bound execute body.
 */
export function prepareInputDelivery(
  authorized: t.PayloadBody,
  sandboxVisible: t.PayloadBody,
): { payload: t.PayloadBody; refs: SandboxInputDeliveryRef[] } {
  if (authorized.files.length !== sandboxVisible.files.length) {
    throw new Error('Sandbox egress changed the input file count');
  }

  const mountFiles = payloadRemoteMountFiles(authorized);
  if (mountFiles.length !== payloadRemoteMountFiles(sandboxVisible).length) {
    throw new Error('Sandbox egress changed the remote mount file count');
  }

  const refs: SandboxInputDeliveryRef[] = [];
  const seen = new Set<string>();
  const cacheKeyFor = (authorizedFile: t.PayloadFileRef): string => {
    const cacheKey = inputCacheKey(
      authorizedFile.storage_session_id,
      authorizedFile.id,
    );
    if (!seen.has(cacheKey)) {
      seen.add(cacheKey);
      refs.push({
        id: authorizedFile.id,
        storage_session_id: authorizedFile.storage_session_id,
        name: authorizedFile.name,
        cache_key: cacheKey,
      });
    }
    return cacheKey;
  };
  const files = sandboxVisible.files.map((sandboxFile, index) => {
    const authorizedFile = authorized.files[index];
    const authorizedIsRef = isFileRef(authorizedFile);
    const sandboxIsRef = isFileRef(sandboxFile);
    if (authorizedIsRef !== sandboxIsRef || authorizedFile.name !== sandboxFile.name) {
      throw new Error(`Sandbox egress changed files[${index}] shape or destination`);
    }
    if (!authorizedIsRef || !sandboxIsRef) return { ...sandboxFile };

    return { ...sandboxFile, input_cache_key: cacheKeyFor(authorizedFile) };
  });

  /* Loaded remote-mount refs ride the same cache: same key, same single
   * delivery per object, matched to the egress-masked copy by position. */
  let mountIndex = 0;
  const remoteMounts = sandboxVisible.remote_mounts?.map(mount => ({
    ...mount,
    entries: mount.entries.map(entry => {
      if (!entry.file) return { ...entry };
      const authorizedFile = mountFiles[mountIndex++];
      if (authorizedFile.name !== entry.file.name) {
        throw new Error(`Sandbox egress changed remote mount ${mount.path} destination`);
      }
      return { ...entry, file: { ...entry.file, input_cache_key: cacheKeyFor(authorizedFile) } };
    }),
  }));

  return {
    payload: { ...sandboxVisible, files, ...(remoteMounts ? { remote_mounts: remoteMounts } : {}) },
    refs,
  };
}
