import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from '@remix-run/cloudflare';
import { requireAuth } from '~/lib/auth';
import { getEffectiveProjectRole } from '~/lib/database';
import { getChatThumbnailPostgres, saveChatThumbnailPostgres } from '~/lib/database-postgresql';
import { canBuildInProject } from '~/lib/project-roles';

/*
 * GET  /api/chats/:id/thumbnail — the picture of the project's app shown on its gallery tile.
 * POST /api/chats/:id/thumbnail — { image: "data:image/jpeg;base64,..." } replaces it.
 *
 * The picture is taken in the builder by a helper inside the app (it runs on the preview's own
 * origin, which Prompify's page cannot photograph) and sent here by the workbench. Anyone who can
 * open the project may see it; only those who can build in it may replace it.
 */

// A tile is a few hundred pixels wide; the helper sends a small JPEG. This only stops abuse.
const MAX_BYTES = 400 * 1024;

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const user = await requireAuth(request, context);
  const chatId = params.id;

  if (!chatId) {
    return json({ error: 'chatId is required' }, { status: 400 });
  }

  if (!user.isModerator) {
    const { role } = await getEffectiveProjectRole(chatId, user.id);

    if (!role) {
      return json({ error: 'Not found' }, { status: 404 });
    }
  }

  const image = await getChatThumbnailPostgres(chatId);

  if (!image) {
    return json({ error: 'Not found' }, { status: 404 });
  }

  return new Response(new Uint8Array(image), {
    headers: {
      'Content-Type': 'image/jpeg',

      // Tiles add ?v=<taken at> to the address, so a new picture is a new URL and this can be cached.
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed' }, { status: 405 });
  }

  const user = await requireAuth(request, context);
  const chatId = params.id;

  if (!chatId) {
    return json({ error: 'chatId is required' }, { status: 400 });
  }

  if (!user.isModerator) {
    const { role } = await getEffectiveProjectRole(chatId, user.id);

    if (!role || !canBuildInProject(role)) {
      return json({ error: 'Not allowed' }, { status: 403 });
    }
  }

  const body = (await request.json().catch(() => null)) as { image?: unknown } | null;
  const match = typeof body?.image === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(body.image) : null;

  if (!match) {
    return json({ error: 'Expected a JPEG data URL in "image"' }, { status: 400 });
  }

  const image = Buffer.from(match[1], 'base64');

  if (image.length === 0 || image.length > MAX_BYTES) {
    return json({ error: 'Image is empty or too large' }, { status: 413 });
  }

  // A JPEG starts with FF D8 FF; anything else is not what the helper sends.
  if (image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
    return json({ error: 'Not a JPEG' }, { status: 400 });
  }

  try {
    await saveChatThumbnailPostgres(chatId, image);
  } catch {
    // The chat row may not exist yet (a brand-new project saves it moments later); the next capture retries.
    return json({ error: 'Could not save the picture' }, { status: 409 });
  }

  return json({ ok: true });
}
