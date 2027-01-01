import { useEffect, useState } from 'react';
import { SERMON_LINKS, subsplashShortLink } from '@upperroom/shared/shared/subsplashShortLink';
import firestore, { doc, getDoc } from '../firebase/firestore';
import type { Sermon } from '../types/SermonTypes';

/** A record of another Subsplash item, and a missing, refused or failed read, all mean there is no link. */
export async function readSermonLink(id: string, subsplashId: string): Promise<string | undefined> {
  try {
    const link = (await getDoc(doc(firestore, SERMON_LINKS, id))).data();
    return link?.subsplashId === subsplashId ? subsplashShortLink(link.shortCode) : undefined;
  } catch {
    return undefined;
  }
}

/** The public page of a sermon's current Subsplash item. Reads one record, and again only when the item changes. */
export default function useSermonLink({ id, subsplashId }: Pick<Sermon, 'id' | 'subsplashId'>) {
  const [found, setFound] = useState<{ id: string; subsplashId: string; href?: string }>();
  useEffect(() => {
    if (!id || !subsplashId) return;
    let current = true;
    void readSermonLink(id, subsplashId).then((href) => {
      if (current) setFound({ id, subsplashId, href });
    });
    return () => {
      current = false;
    };
  }, [id, subsplashId]);
  const read = found?.id === id && found.subsplashId === subsplashId;
  return { href: read ? found.href : undefined, loading: Boolean(id && subsplashId) && !read };
}
