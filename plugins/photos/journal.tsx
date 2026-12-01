import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { JournalGrid, photoIdentity, photoLabel } from './journal-grid.tsx';
import type { Selection } from './journal-grid.tsx';
import { JournalError, unwrap } from './journal-images.ts';
import type { Rpc } from './journal-images.ts';
import type { PhotoAlbum, PhotoIndex, rpcContract } from './contract.ts';
import { indexNotice, indexProgress, isGathering, observeIndex, toggleSelection } from './journal-model.ts';
import { byteLength, clampBytes, shareGallery, GALLERY_LIMIT, TITLE_LIMIT, WORDS_LIMIT } from './share.ts';
import { journalDialogGestures, useJournalDialog, useSwipeDismiss } from './journal-dialog.ts';
import './journal.css';

type Status = z.infer<typeof rpcContract.status.output>;
type Library = { id: string; name: string; kind: 'personal' | 'shared' };
const spring = { type: 'spring', stiffness: 420, damping: 34, mass: 0.8 } as const;
const grainSettings = '/plugins/photos?configure=photos';
const settingsLink = '/plugins/icloud?configure=icloud';
const groupName = (handle: string) => handle.split('.')[0].replace(/^./, letter => letter.toUpperCase());

function dateRange(photos: Selection[]) {
  const days = photos.flatMap(({ asset }) => asset.created && Number.isFinite(Date.parse(asset.created))
    ? [asset.created.slice(0, 10)] : []).sort();
  if (!days.length) return null;
  const first = new Date(days[0]);
  const last = new Date(days.at(-1)!);
  const format = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return format.formatRange(first, last);
}

function LockIcon() {
  return <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13"><rect x="3" y="7" width="10" height="7" rx="2" fill="currentColor" /><path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>;
}

function Preview({ photo, decorative = false }: { photo: Selection; decorative?: boolean }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!photo.preview) { setUrl(undefined); return; }
    const url = URL.createObjectURL(photo.preview);
    setUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [photo.preview]);
  return url ? <img src={url} alt={decorative ? '' : photoLabel(photo)} decoding="async" />
    : <span className="pa-journal__preview-placeholder" role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : photoLabel(photo)} />;
}

function Compose({ rpc, photos, group, title, words, setTitle, setWords, onClose, onShared }: {
  rpc: Rpc;
  photos: Selection[]; group: Status['group']; title: string; words: string;
  setTitle(value: string): void; setWords(value: string): void; onClose(): void; onShared(name: string, url: string | null): void;
}) {
  const dialog = useJournalDialog();

  const [sending, setSending] = useState(false);
  const reducedMotion = useReducedMotion();
  const [note, setNote] = useState('');
  const [progress, setProgress] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [account, setAccount] = useState<Status['grainSignIn']>();
  const request = useRef<AbortController | null>(null);
  const close = () => { if (!request.current) onClose(); };
  const dismiss = useSwipeDismiss(close);
  useEffect(() => {
    let alive = true;
    function refresh() {
      void rpc.call('grainSignIn', null).then(value => { if (alive) setAccount(value); }).catch(() => {});
    }
    refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 5000);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
      request.current?.abort();
    };
  }, [rpc]);
  const [cover, ...rest] = photos;
  const when = dateRange(photos);
  const titleLeft = TITLE_LIMIT - byteLength(title);
  const wordsLeft = WORDS_LIMIT - byteLength(words);
  const name = group ? groupName(group.handle) : null;

  async function share() {
    if (!group || !name || account?.state !== 'signed_in' || request.current) return;
    if (!title.trim()) { setNote('Add a title first.'); return; }
    const controller = new AbortController();
    request.current = controller;
    setSending(true); setNote(''); setProgress(uncertain ? 'Checking the share…' : 'Checking the group…');
    try {
      const result = await shareGallery(rpc, {
        job: crypto.randomUUID(), library: cover.library, group, checkOnly: uncertain, title: title.trim(), words: words.trim(),
        ids: photos.map(photo => photo.asset.id),
      }, update => setProgress(update.state === 'preparing' ? `Preparing photo ${update.current} of ${update.total}…`
        : update.state === 'uploading' ? `Uploading photo ${update.current} of ${update.total}…`
          : update.state === 'posting' ? 'Posting the gallery…' : 'Checking the group…'), controller.signal);
      if (result.state === 'shared') onShared(name, result.url);
      else if (result.state === 'not_sent') {
        setUncertain(false); setNote('BB found no posting attempt for this gallery. You can share it again.');
      } else {
        setNote(result.message);
        setUncertain(value => value || result.state === 'uncertain');
      }
    } catch {
      if (!controller.signal.aborted) {
        setUncertain(true);
        setNote('BB couldn’t check the share. Check its status before sharing again.');
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setSending(false);
    }
  }

  return <dialog ref={dialog} {...journalDialogGestures} className="pa-journal__sheet" aria-labelledby="pa-journal-compose-title"
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
    <header className="pa-journal__sheet-bar" {...dismiss}>
      <span className="pa-journal__grabber" aria-hidden="true" />
      <button className="pa-journal__quiet" type="button" disabled={sending} onClick={close}>Cancel</button>
      <h2 id="pa-journal-compose-title" className="pa-journal__serif">New gallery</h2>
    </header>
    <motion.div className="pa-journal__sheet-body" initial={reducedMotion ? false : { opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
      <figure className="pa-journal__cover"><Preview photo={cover} /></figure>
      {rest.length > 0 && <ul className="pa-journal__strip" aria-label="Other photos in this gallery">
        {rest.map(photo => <li key={photoIdentity(photo)}><Preview photo={photo} /></li>)}
      </ul>}
      <label className="pa-journal__field">
        <span>Title</span>
        <input className="pa-journal__title-input" value={title} disabled={sending || uncertain}
          onChange={event => setTitle(clampBytes(event.target.value, TITLE_LIMIT))} aria-describedby="pa-journal-title-left" />
        <small id="pa-journal-title-left" className="pa-journal__left" aria-live="polite">{titleLeft <= 20 ? titleLeft === 0 ? 'Title is full' : `${titleLeft} left` : ''}</small>
      </label>
      <label className="pa-journal__field">
        <span>A few words <em>(optional)</em></span>
        <textarea className="pa-journal__words" value={words} disabled={sending || uncertain} rows={3} placeholder="What was the story?"
          onChange={event => setWords(clampBytes(event.target.value, WORDS_LIMIT))} aria-describedby="pa-journal-words-left" />
        <small id="pa-journal-words-left" className="pa-journal__left" aria-live="polite">{wordsLeft <= 60 ? wordsLeft === 0 ? 'Limit reached' : `${wordsLeft} left` : ''}</small>
      </label>
      <div className="pa-journal__chips">
        <span className="pa-journal__chip">{photos.length === 1 ? '1 photo' : `${photos.length} photos`}{when ? ` · ${when}` : ''}</span>
      </div>
    </motion.div>
    <footer className="pa-journal__sheet-footer">
      {note && <p className="pa-journal__note" role="alert">{note}</p>}
      {sending && <p className="pa-journal__note" role="status">{progress}</p>}
      {account && account.state !== 'signed_in' &&
        <a className="pa-journal__sign-in" href={grainSettings} target="_blank" rel="noopener noreferrer">
          {account.state === 'expired' ? 'Sign in to Grain again' : 'Sign in to Grain'}
        </a>}
      <div className="pa-journal__sheet-actions">
        {group ? <span className="pa-journal__chip pa-journal__chip--to" title={group.handle}><LockIcon /> Sharing with {name} · private</span>
          : <a className="pa-journal__sign-in" href={grainSettings} target="_blank" rel="noopener noreferrer">Choose a Grain group</a>}
        <button type="button" className="pa-journal__primary" disabled={sending || !group || account?.state !== 'signed_in'}
          onClick={() => void share()}>
          {uncertain ? 'Check share status' : `Share with ${name ?? 'your group'}`}
        </button>
      </div>
    </footer>
  </dialog>;
}

function Albums({ rpc, library, parent, onOpen }: {
  rpc: Rpc; library: string; parent: string | null; onOpen(album: PhotoAlbum): void;
}) {
  const [albums, setAlbums] = useState<PhotoAlbum[] | null>(null);
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setFailure('');
    void rpc.call('photoAlbums', { library }).then(reply => {
      if (active) setAlbums(unwrap(reply).albums.filter(album => album.kind !== 'smart' || !['Hidden', 'Recently Deleted'].includes(album.name)));
    }).catch(error => { if (active) setFailure(error instanceof JournalError ? error.message : 'Albums couldn’t be opened.'); });
    return () => { active = false; };
  }, [rpc, library, retry]);
  const folders = new Set(albums?.filter(album => album.kind === 'folder').map(album => album.id));
  const visible = albums?.filter(album => (album.parent && folders.has(album.parent) ? album.parent : null) === parent);
  return <section className="pa-journal__album-view" aria-label="Albums">
    {failure && <div className="pa-journal__notice" role="alert">{failure}
      <button className="pa-journal__quiet" type="button" onClick={() => setRetry(value => value + 1)}>Try again</button>
    </div>}
    {!albums && !failure && <p className="pa-journal__quiet-text" role="status">Loading albums…</p>}
    {visible?.length === 0 && <p className="pa-journal__quiet-text">No albums here.</p>}
    {!!visible?.length && <ul className="pa-journal__albums">
      {visible.map(album => <li key={album.id}>
        <button type="button" className="pa-journal__album" onClick={() => onOpen(album)}>
          <span className="pa-journal__serif">{album.name}</span>
          <span className="pa-journal__album-detail">{album.kind === 'folder' ? 'Folder'
            : album.count === null ? '' : album.count.toLocaleString() + (album.count === 1 ? ' item' : ' items')}</span>
        </button>
      </li>)}
    </ul>}
  </section>;
}

function LibraryView({ rpc, library, libraries, onLibrary, group }: {
  rpc: Rpc; library: Library; libraries: Library[]; onLibrary(id: string): void; group: Status['group'];
}) {
  const [index, setIndex] = useState<PhotoIndex | null>(null);
  const [retryIndex] = useState(() => new EventTarget());
  const [album, setAlbum] = useState<PhotoAlbum | null>(null);
  const [albumsOpen, setAlbumsOpen] = useState(false);
  const [folders, setFolders] = useState<PhotoAlbum[]>([]);
  const [selecting, setSelecting] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const albumsButton = useRef<HTMLButtonElement>(null);
  const selectButton = useRef<HTMLButtonElement>(null);
  const makeButton = useRef<HTMLButtonElement>(null);
  const headerFocus = useRef<'back' | 'albums' | null>(null);
  const [selected, setSelected] = useState<Selection[]>([]);
  const [composing, setComposing] = useState(false);
  const [title, setTitle] = useState('');
  const [words, setWords] = useState('');
  const [shared, setShared] = useState<{ name: string; url: string | null } | null>(null);
  const receiptNotice = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shared) receiptNotice.current?.focus({ preventScroll: true }); }, [shared]);
  const reducedMotion = useReducedMotion();
  const order = useMemo(() => new Map(selected.map((photo, index) => [photoIdentity(photo), index + 1])), [selected]);

  useEffect(() => {
    const controller = new AbortController();
    void observeIndex(() => rpc.call('photoIndexStatus', { library: library.id }), setIndex, controller.signal, retryIndex);
    return () => controller.abort();
  }, [rpc, library.id, retryIndex]);

  function retry() {
    retryIndex.dispatchEvent(new Event('retry'));
  }

  function toggle(photo: Selection) {
    setSelected(list => list.length === GALLERY_LIMIT && !list.some(item => photoIdentity(item) === photoIdentity(photo))
      ? list : toggleSelection(list, photo, photoIdentity));
  }

  function closeCompose() {
    setComposing(false);
    // Native dialog restoration depends on the opener already having focus.
    requestAnimationFrame(() => makeButton.current?.focus({ preventScroll: true }));
  }

  function browseAlbums() {
    setAlbumsOpen(true);
    headerFocus.current = 'back';
  }

  function back() {
    if (album) {
      setAlbum(null);
      browseAlbums();
    } else if (folders.length) {
      setFolders(trail => trail.slice(0, -1));
      backButton.current?.focus({ preventScroll: true });
    } else {
      setAlbumsOpen(false);
      headerFocus.current = 'albums';
    }
  }

  useLayoutEffect(() => {
    if (headerFocus.current === 'back') backButton.current?.focus({ preventScroll: true });
    if (headerFocus.current === 'albums') albumsButton.current?.focus({ preventScroll: true });
    headerFocus.current = null;
  }, [albumsOpen, album]);

  useEffect(() => {
    if (!albumsOpen && !album && !selecting) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('dialog') || root.current?.querySelector('dialog[open]')
        || target !== document.body && !root.current?.contains(target)) return;
      event.preventDefault();
      if (albumsOpen || album) back();
      else {
        setSelecting(false);
        selectButton.current?.focus({ preventScroll: true });
      }
    }
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [albumsOpen, album, folders.length, selecting]);

  const gathering = index && isGathering(index) && !index.updatedAt;
  const notice = indexNotice(index);
  const folder = folders.at(-1);
  const heading = albumsOpen ? folder?.name ?? 'Albums' : album?.name ?? 'All Photos';
  const count = albumsOpen ? null : album ? album.count : index?.total;

  return <div className="pa-journal__library" ref={root}>
    <header className="pa-journal__header">
      <div className="pa-journal__heading">
        {(albumsOpen || album) && <button className="pa-journal__quiet pa-journal__back" type="button" ref={backButton} onClick={back}>
          {albumsOpen && !folder ? 'Close' : '‹ Back'}
        </button>}
        <h1 className="pa-journal__serif">{heading}</h1>
        {count != null && !gathering && <p className="pa-journal__meta">{count.toLocaleString()} {count === 1 ? 'item' : 'items'}</p>}
      </div>
      {!albumsOpen && <div className="pa-journal__actions">
        {!album && libraries.length > 1 && <label className="pa-journal__library-picker">
          <span className="pa-journal__sr">Photo library</span>
          <select value={library.id} onChange={event => onLibrary(event.currentTarget.value)}>
            {libraries.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>}
        {!album && <button className="pa-journal__pill" type="button" ref={albumsButton} onClick={browseAlbums}>Albums</button>}
        <button className="pa-journal__pill" type="button" ref={selectButton} onClick={() => setSelecting(value => !value)}>
          {selecting ? 'Cancel' : 'Select'}
        </button>
      </div>}
    </header>

    {shared && <div className="pa-journal__notice" role="status" tabIndex={-1} ref={receiptNotice}>
      <span>Shared with {shared.name}.</span>
      {shared.url && <a className="pa-journal__quiet" href={shared.url} target="_blank" rel="noopener noreferrer">View gallery</a>}
      <button type="button" className="pa-journal__quiet" onClick={() => { setShared(null); selectButton.current?.focus(); }}>Dismiss</button>
    </div>}
    {!index && <p className="pa-journal__quiet-text" role="status">Loading photos…</p>}
    {gathering && !notice && <div className="pa-journal__progress">
      <span id="pa-journal-index-label" role="status">{indexProgress(index)}</span>
      <progress aria-labelledby="pa-journal-index-label" max={index.total || undefined}
        value={index.total ? Math.min(index.indexed, index.total) : undefined} />
    </div>}
    {notice === 'refresh-failed' && <div className="pa-journal__refresh">
      <span role="status">Couldn’t check for new photos.</span>
      <button type="button" onClick={retry}>Try again</button>
    </div>}
    {notice === 'load-failed' && <div className="pa-journal__notice" role="alert">
      <span>Couldn’t open your photos.</span>
      <button type="button" className="pa-journal__quiet" onClick={retry}>Try again</button>
    </div>}
    {notice === 'reconnect' && <div className="pa-journal__notice" role="alert">
      <span>Reconnect Apple in iCloud settings.</span>
      <a className="pa-journal__quiet" href={settingsLink}>Open iCloud settings</a>
    </div>}
    {albumsOpen ? <Albums rpc={rpc} library={library.id} parent={folder?.id ?? null} onOpen={next => {
      if (next.kind === 'folder') {
        setFolders(trail => [...trail, next]);
        backButton.current?.focus({ preventScroll: true });
      } else {
        setAlbum(next);
        setAlbumsOpen(false);
        headerFocus.current = 'back';
      }
    }} />
      : index && (!notice || notice === 'refresh-failed' || index.indexed > 0) && <JournalGrid key={album ? `album:${album.id}` : 'all'}
        rpc={rpc} library={library.id} album={album?.id ?? null} index={index} selecting={selecting} selection={order} onToggle={toggle} />}

    <AnimatePresence>
      {!albumsOpen && selected.length > 0 && <motion.div className="pa-journal__tray" role="region" aria-label="Selected photos"
        initial={reducedMotion ? false : { opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
        exit={reducedMotion ? undefined : { opacity: 0, y: 16 }} transition={spring}>
        <span className="pa-journal__tray-thumbs" aria-hidden="true">
          {selected.slice(0, 4).map(photo => <Preview key={photoIdentity(photo)} photo={photo} decorative />)}
        </span>
        <span className="pa-journal__tray-count">{selected.length.toLocaleString()} {selected.length === 1 ? 'photo' : 'photos'}{selected.length === GALLERY_LIMIT ? ' · limit reached' : ''}</span>
        <button type="button" className="pa-journal__tray-clear" onClick={() => setSelected([])}>Clear</button>
        <button type="button" className="pa-journal__tray-make" ref={makeButton} onClick={() => setComposing(true)}>Make a gallery</button>
      </motion.div>}
    </AnimatePresence>

    {composing && selected.length > 0 && <Compose rpc={rpc} photos={selected} group={group} title={title} words={words}
      setTitle={setTitle} setWords={setWords} onClose={closeCompose} onShared={(name, url) => {
        setComposing(false); setSelecting(false); setSelected([]); setTitle(''); setWords(''); setShared({ name, url });
      }} />}
  </div>;
}

export function JournalPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const [libraries, setLibraries] = useState<Library[] | null>(null);
  const [libraryId, setLibraryId] = useState('');
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setFailure('');
    void (async () => {
      try {
        const next = await rpc.call('status', null);
        if (!active) return;
        setStatus(next);
        if (next.apple !== 'shared') return;
        const result = unwrap(await rpc.call('photoLibraries', null));
        if (!active) return;
        setLibraries(result.libraries);
        setLibraryId((result.libraries.find(library => library.kind === 'personal') ?? result.libraries[0])?.id ?? '');
      } catch (error) {
        if (active) setFailure(error instanceof JournalError ? error.message : 'Your photo libraries couldn’t be opened.');
      }
    })();
    return () => { active = false; };
  }, [rpc, retry]);

  const library = libraries?.find(item => item.id === libraryId);
  if (library) return <MotionConfig reducedMotion="user">
    <div className="pa-journal"><LibraryView key={library.id} rpc={rpc} library={library} libraries={libraries!}
      onLibrary={setLibraryId} group={status?.group ?? null} /></div>
  </MotionConfig>;

  const configured = status?.apple === 'shared';
  const showRecovery = !!failure || !!status && !configured || libraries?.length === 0;
  return <div className="pa-journal"><div className="pa-journal__empty">
    <h1 className="pa-journal__serif">{showRecovery ? 'Your photos will appear here' : 'All Photos'}</h1>
    <p role={failure ? 'alert' : 'status'}>{failure || (status?.apple === 'disconnected'
      ? 'Connect your Apple account in iCloud settings.'
      : status?.apple === 'unavailable' ? 'Enable or update the iCloud plugin in Settings.'
        : libraries?.length === 0 ? 'No photo library was found in iCloud.' : 'Loading photos…')}</p>
    {showRecovery && <div className="pa-journal__row">
      <a className="pa-journal__primary" href={settingsLink}>Open iCloud settings</a>
      <button type="button" className="pa-journal__quiet" onClick={() => setRetry(value => value + 1)}>Try again</button>
    </div>}
  </div></div>;
}
