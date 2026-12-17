import { getAuthenticatedToken } from '../middleware/auth.js';
import { createSuccessResponse } from '../utils/errors.js';
import {
  ArchiveError, archiveConfiguration, archiveStatus, changeArchive,
  pollArchiveConnection, runOneDriveArchive, startArchiveConnection
} from '../services/oneDriveArchive.js';

const noStore = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export async function handleOneDriveAction({ request, env, sys, data }) {
  const config = archiveConfiguration(env, sys);
  const requestUrl = new URL(request.url);
  const sameOrigin = requestUrl.protocol === 'https:' && request.headers.get('Origin') === requestUrl.origin;
  if (!sameOrigin) return Response.json({ error: 'same_origin_required' }, { status: 403, headers: noStore });
  try {
    if (data.action === 'onedrive_status') return createSuccessResponse(await archiveStatus(env, sys), noStore);
    if (!config) throw new ArchiveError('unconfigured');
    const session = await getAuthenticatedToken(request, env, sys);
    if (!session) throw new ArchiveError('sign_in_required');
    if (data.action === 'onedrive_connect') {
      return createSuccessResponse(await startArchiveConnection(env, config, session, data.client_id ?? null), noStore);
    }
    if (data.action === 'onedrive_poll') {
      return createSuccessResponse(await pollArchiveConnection(env, config, session), noStore);
    }
    if (data.action === 'onedrive_run') {
      const result = await runOneDriveArchive(env, sys, Date.now(), Date.now(), true);
      return createSuccessResponse({ ...await archiveStatus(env, sys), result }, noStore);
    }
    if (['onedrive_enable', 'onedrive_pause', 'onedrive_disconnect','onedrive_cancel'].includes(data.action)) {
      await changeArchive(env, data.action.slice('onedrive_'.length), session);
      return createSuccessResponse(await archiveStatus(env, sys), noStore);
    }
    throw new ArchiveError('unsupported_action');
  } catch (error) {
    return Response.json({ error: error instanceof ArchiveError ? error.code : 'archive_failed' },
      { status: error instanceof ArchiveError ? 400 : 500, headers: noStore });
  }
}
