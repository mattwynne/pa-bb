import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { experimental_Icon as Icon, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { Alert } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import { EmptyState, EmptyStatePanel } from './components/ui/empty-state.js';
import { Input } from './components/ui/input.js';
import { Textarea } from './components/ui/textarea.js';
import { JournalGrid, photoIdentity, photoLabel } from './journal-grid.tsx';
import type { Selection } from './journal-grid.tsx';
import { JournalError, unwrap } from './journal-images.ts';
import type { Rpc } from './journal-images.ts';
import type { PhotoAlbum, PhotoIndex, rpcContract } from './contract.ts';
import { bothLibraries, combinedLibraries } from './journal-libraries.ts';
import type { PhotoLibrary } from './journal-libraries.ts';
import { indexNotice, indexProgress, isGathering, observeIndex, toggleSelection } from './journal-model.ts';
import { byteLength, clampBytes, GALLERY_LIMIT, TITLE_LIMIT, WORDS_LIMIT } from './share.ts';
import { destinationDetail, preferredDestination } from './destination.ts';
import type { Destination } from './destination.ts';
import { useDestinations } from './use-destinations.ts';
import { DestinationAvatars, DestinationName, DestinationOption } from './journal-destination.tsx';
import { journalDialogGestures, useComposerViewport, useJournalDialog, useSwipeDismiss } from './journal-dialog.ts';
import { PreparedReview } from './journal-review.tsx';
import { canCancelReview, reviewAccess, useGalleryShare } from './use-gallery-share.ts';
import './journal.css';

type Status = z.infer<typeof rpcContract.status.output>;
type LibraryChoices = { libraries: PhotoLibrary[]; selected: string | null };
const spring = { type: 'spring', stiffness: 420, damping: 34, mass: 0.8 } as const;
const grainSettings = '/plugins/photos?configure=photos';
const settingsLink = '/plugins/icloud?configure=icloud';

function dateRange(photos: Selection[]) {
  const days = photos.flatMap(({ asset }) => asset.created && Number.isFinite(Date.parse(asset.created))
    ? [asset.created.slice(0, 10)] : []).sort();
  if (!days.length) return null;
  const first = new Date(days[0]);
  const last = new Date(days.at(-1)!);
  const format = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return format.formatRange(first, last);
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

type LocationReply = z.infer<typeof rpcContract.galleryLocations.output>;

function formatCoordinates({ latitude, longitude }: { latitude: string; longitude: string }, digits: number) {
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: digits });
  const lat = Number(latitude);
  const lon = Number(longitude);
  return `${format.format(Math.abs(lat))}° ${lat < 0 ? 'S' : 'N'}, ${format.format(Math.abs(lon))}° ${lon < 0 ? 'W' : 'E'}`;
}

function GalleryLocations({ rpc, photos }: { rpc: Rpc; photos: Selection[] }) {
  const selection = useMemo(() => ({ library: photos[0].library, ids: photos.map(photo => photo.asset.id) }), [photos]);
  const [reply, setReply] = useState<LocationReply>();
  useEffect(() => {
    let active = true;
    setReply(undefined);
    void rpc.call('galleryLocations', selection).then(
      result => { if (active) setReply(result); },
      () => { if (active) setReply({ ok: false, error: 'Couldn’t check photo locations.' }); },
    );
    return () => { active = false; };
  }, [rpc, selection]);
  const locations = reply?.ok ? reply.locations : [];
  const tagged = locations.filter(location => location !== null && location !== 'unavailable');
  const first = tagged[0];
  const incomplete = locations.includes('unavailable');
  const summary = !reply ? 'Checking…'
    : !reply.ok || (!first && incomplete) ? 'Couldn’t check GPS'
    : first ? formatCoordinates(first, 2) : 'No GPS found';
  const expandable = locations.length > 1 && (Boolean(first) || incomplete);
  const row = <>
    <span className="pa-journal__location-icon" aria-hidden="true"><span /></span>
    <span className="pa-journal__location-label">
      <strong>Gallery location</strong>
      {first && <small>Exact GPS{photos.length > 1 && ` · ${tagged.length} of ${photos.length}`}</small>}
    </span>
    <span className="pa-journal__location-value" role="status">{summary}</span>
  </>;
  return <section className="pa-journal__location" aria-label="Gallery location">
    {expandable ? <details>
      <summary className="pa-journal__location-row" aria-label="Gallery location, per-photo locations">
        {row}<span className="pa-journal__location-chevron" aria-hidden="true" />
      </summary>
      <ol className="pa-journal__location-photos" aria-label="Per-photo locations">
        {locations.map((location, index) => <li key={selection.ids[index]}>
          <Preview photo={photos[index]} decorative />
          <span>Photo {index + 1}</span>
          <span className="pa-journal__location-value">
            {location === 'unavailable' ? 'Couldn’t check GPS' : location ? formatCoordinates(location, 5) : 'No GPS found'}
          </span>
        </li>)}
      </ol>
    </details> : <div className="pa-journal__location-row">{row}</div>}
  </section>;
}

function Compose({ rpc, photos, title, words, setTitle, setWords, onClose, onShared }: {
  rpc: Rpc;
  photos: Selection[]; title: string; words: string;
  setTitle(value: string): void; setWords(value: string): void; onClose(): void; onShared(destination: Destination, url: string | null): void;
}) {
  const dialog = useJournalDialog();
  const body = useRef<HTMLDivElement>(null);
  useComposerViewport(dialog, body);
  const sharing = useGalleryShare(rpc, onShared);
  const { pending, review, sending, note, setNote, progress, uncertain, decision, disconnected } = sharing;
  const [ready, setReady] = useState<{ token: string; ready: boolean }>();
  const imagesReady = useCallback((token: string, ready: boolean) => setReady({ token, ready }), []);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!review) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [review?.review]);
  const expired = Boolean(review && now >= Date.parse(review.expiresAt));
  const locked = Boolean(pending) || sending || uncertain;
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const [account, setAccount] = useState<Status['grainSignIn']>();
  const accountHandle = account?.state === 'signed_in' ? account.handle : null;
  const { list, error: destinationError, refresh } = useDestinations(rpc, accountHandle);
  const [choice, setChoice] = useState<{ did: string; destination: Destination }>();
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState(false);
  const audienceId = useId();
  const chooser = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const reviewWasVisible = useRef(false);
  const restoreChooser = useRef(false);
  const destination = pending?.destination ?? (uncertain ? choice?.destination : choice && choice.did === list?.accountDid
    ? choice.destination : preferredDestination(list));
  const expectedAccount = pending?.gallery.expectedAccount ?? (uncertain ? choice?.did : list?.accountDid);
  const draftPhotos = pending?.photos ?? photos;
  const mismatch = Boolean(pending && ((account && account.state !== 'signed_in') ||
    (accountHandle && accountHandle !== pending.handle) || (list && list.accountDid !== pending.gallery.expectedAccount) ||
    photos[0].library !== pending.gallery.library || JSON.stringify(photos.map(photo => photo.asset.id)) !== JSON.stringify(pending.gallery.ids) ||
    title.trim() !== pending.gallery.title || words.trim() !== pending.gallery.words));
  const access = useMemo(() => pending && review ? reviewAccess(pending, review) : undefined, [pending, review]);
  const canCancel = Boolean(review && canCancelReview(decision));
  const canApprove = Boolean(review && ready?.token === review.review && ready.ready && !expired && !mismatch &&
    !accountUnavailable && !disconnected && !sharing.checkingStatus && decision === null);
  useLayoutEffect(() => {
    if (review) reviewWasVisible.current = true;
    else if (!pending && reviewWasVisible.current) {
      reviewWasVisible.current = false;
      (dialog.current?.querySelector<HTMLButtonElement>('.pa-journal__sheet-share:not(:disabled)') ?? back.current)?.focus({ preventScroll: true });
    }
  }, [review?.review, Boolean(pending)]);
  const close = () => {
    if (pending) { if (canCancel) void sharing.decide('cancel'); }
    else if (!sending) onClose();
  };
  const dismiss = useSwipeDismiss(choosing ? closeChooser : close);
  useLayoutEffect(() => {
    if (choosing) {
      back.current?.focus();
      restoreChooser.current = true;
    } else if (restoreChooser.current) {
      (chooser.current ?? back.current)?.focus({ preventScroll: true });
      restoreChooser.current = false;
    }
  }, [choosing]);
  useEffect(() => {
    let alive = true;
    function refresh() {
      void rpc.call('grainSignIn', null).then(value => { if (alive) { setAccount(value); setAccountUnavailable(false); } })
        .catch(() => { if (alive) setAccountUnavailable(true); });
    }
    refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 5000);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [rpc]);
  const [cover, ...rest] = draftPhotos;
  const when = dateRange(draftPhotos);
  const titleLeft = TITLE_LIMIT - byteLength(title);
  const wordsLeft = WORDS_LIMIT - byteLength(words);
  function closeChooser() {
    setChoosing(false);
  }

  function openChooser() {
    if (saving || locked) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && body.current?.contains(focused)) focused.blur();
    setChoosing(true);
  }

  async function choose(item: Destination) {
    if (!accountHandle || !list || item.unavailable || saving || locked) return;
    setChoice({ did: list.accountDid, destination: item });
    setNote('');
    closeChooser();
    setSaving(true);
    try { unwrap(await rpc.call('rememberDestination', { destination: item.id, expectedAccount: list.accountDid })); }
    catch { setNote('BB couldn’t remember this choice for the next gallery.'); }
    finally { setSaving(false); }
  }

  function share() {
    if (pending) {
      if (disconnected) sharing.check();
      else if (canApprove && review && Date.now() < Date.parse(review.expiresAt)) void sharing.decide('approve');
      return;
    }
    if (!destination || !accountHandle || !expectedAccount || sending || saving) return;
    setChoice({ did: expectedAccount, destination });
    setChoosing(false);
    if (!title.trim()) { setNote('Add a title first.'); return; }
    const gallery = uncertain && sharing.last ? { ...sharing.last.gallery, job: crypto.randomUUID(), checkOnly: true }
      : { job: crypto.randomUUID(), library: cover.library, destination: destination.id, expectedAccount,
        expectedVisibility: destination.visibility ?? undefined, checkOnly: false,
        title: title.trim(), words: words.trim(), ids: photos.map(photo => photo.asset.id) };
    sharing.start({ gallery, destination, handle: accountHandle, photos: uncertain && sharing.last ? sharing.last.photos : photos,
      ...(uncertain && sharing.last && { originalJob: sharing.last.originalJob ?? sharing.last.gallery.job }) });
  }

  return <dialog ref={dialog} {...journalDialogGestures} className="pa-journal__sheet" aria-labelledby="pa-journal-compose-title"
    onCancel={event => { event.preventDefault(); if (choosing) closeChooser(); else close(); }}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (choosing) closeChooser();
        else close();
      }
    }}>
    <header className="pa-journal__sheet-bar" {...dismiss}>
      <span className="pa-journal__grabber" aria-hidden="true" />
      <Button ref={back} variant="ghost" type="button" aria-label={review ? 'Cancel review' : undefined}
        disabled={pending ? !canCancel : sending} onClick={choosing ? closeChooser : close}>
        {choosing ? 'Back' : 'Cancel'}
      </Button>
      <h2 id="pa-journal-compose-title" className="pa-journal__serif">{choosing ? 'Post to' : review ? 'Review photos' : 'New gallery'}</h2>
      {!choosing && <Button type="button" className="pa-journal__sheet-share h-auto whitespace-normal"
        disabled={pending ? disconnected ? false : !canApprove : sending || saving || !destination || !accountHandle}
        aria-label={disconnected || uncertain ? 'Check share status' : review ? destination?.visibility === 'public'
          ? 'Share reviewed photos publicly' : `Share reviewed photos with ${destination?.name}`
          : sharing.prepareAgain ? 'Prepare again' : destination?.visibility === 'public' ? 'Share publicly'
            : destination ? `Share with ${destination.name}` : undefined}
        onClick={() => void share()}>
        {disconnected || uncertain ? 'Check status' : review ? destination?.visibility === 'public' ? 'Share publicly' : 'Approve & share'
          : sharing.prepareAgain ? 'Prepare again' : destination?.visibility === 'public' ? 'Share publicly' : 'Share'}
      </Button>}
    </header>
    <div ref={body} className="pa-journal__sheet-body" hidden={choosing}>
      {review && access ? <PreparedReview key={review.review} rpc={rpc} access={access} review={review} total={pending!.gallery.ids.length}
        disabled={expired || mismatch || disconnected || Boolean(decision)} decisionPending={decision !== null} onReady={imagesReady} />
        : <figure className="pa-journal__cover"><Preview photo={cover} /></figure>}
      {!review && rest.length > 0 && <ul className="pa-journal__strip" aria-label="Other photos in this gallery">
        {rest.map(photo => <li key={photoIdentity(photo)}><Preview photo={photo} /></li>)}
      </ul>}
      <GalleryLocations rpc={rpc} photos={draftPhotos} />
      <label className="pa-journal__field">
        <span>Title</span>
        <Input className="pa-journal__serif h-auto py-1.5 text-[clamp(1.5rem,4vw,1.875rem)] leading-tight max-md:pointer-coarse:text-2xl" value={pending?.gallery.title ?? title} disabled={locked}
          onChange={event => setTitle(clampBytes(event.target.value, TITLE_LIMIT))} aria-describedby="pa-journal-title-left" />
        <small id="pa-journal-title-left" className="pa-journal__left" aria-live="polite">{titleLeft <= 20 ? titleLeft === 0 ? 'Title is full' : `${titleLeft} left` : ''}</small>
      </label>
      <label className="pa-journal__field">
        <span>A few words <em>(optional)</em></span>
        <Textarea className="pa-journal__serif resize-y text-base leading-relaxed" value={pending?.gallery.words ?? words} disabled={locked} rows={3} placeholder="What was the story?"
          onChange={event => setWords(clampBytes(event.target.value, WORDS_LIMIT))} aria-describedby="pa-journal-words-left" />
        <small id="pa-journal-words-left" className="pa-journal__left" aria-live="polite">{wordsLeft <= 60 ? wordsLeft === 0 ? 'Limit reached' : `${wordsLeft} left` : ''}</small>
      </label>
      <div className="pa-journal__chips">
        <span className="pa-journal__chip">{photos.length === 1 ? '1 photo' : `${photos.length} photos`}{when ? ` · ${when}` : ''}</span>
      </div>
    </div>
    <footer className={`pa-journal__sheet-footer${review ? ' is-review' : ''}`} hidden={choosing}>
      {review && expired && <Alert>This review expired. Wait for its status, then choose Prepare again to review new images. Nothing will be shared automatically.</Alert>}
      {review && mismatch && <Alert>The account or draft changed. Cancel this review before preparing the gallery again.</Alert>}
      {review && accountUnavailable && <Alert>Couldn’t check the Grain account. Sharing is disabled until the connection recovers.</Alert>}
      {note && <Alert>{note}</Alert>}
      {review && decision && <Alert role="status">{decision === 'approving' || decision === 'approved'
        ? 'Starting the reviewed share…' : decision === 'cancelling' || decision === 'cancelled' ? 'Cancelling review…'
          : decision === 'approval_unknown_pending' ? 'You can try cancelling this same review. Approval won’t be retried.'
            : 'Waiting to confirm this share’s status…'}</Alert>}
      {pending && (disconnected || decision === 'approval_unknown' || decision === 'cancel_unknown') &&
        <Button type="button" variant="outline" className="min-h-11" disabled={sharing.checkingStatus} onClick={sharing.check}>Check this share’s status</Button>}
      {sharing.checkingStatus && <Alert role="status">Checking this share’s status…</Alert>}
      {sending && <Alert role="status">{progress}</Alert>}
      {account && account.state !== 'signed_in' &&
        <a className="pa-journal__sign-in" href={grainSettings} target="_blank" rel="noopener noreferrer">
          {account.state === 'expired' ? 'Sign in to Grain again' : 'Sign in to Grain'}
        </a>}
      {accountHandle && destinationError && <Alert className="pa-journal__read-notice">
        <span>{destinationError}</span><Button type="button" variant="ghost" onClick={refresh}>Try again</Button>
      </Alert>}
      {accountHandle && !list && !destinationError && <p className="pa-journal__destination-detail" role="status">Loading Grain destinations…</p>}
      {(pending || uncertain || (accountHandle && list)) && <button ref={chooser} type="button" className="pa-journal__destination-picker"
        disabled={locked} aria-disabled={saving || undefined} aria-describedby={destination ? audienceId : undefined}
        data-destination={destination?.kind} onClick={openChooser}>
        <span className="pa-journal__destination-label">Post to</span>
        <span className="pa-journal__destination-summary">
          <DestinationName destination={destination} />
          {destination && <span className="pa-journal__destination-detail">{destinationDetail(destination)}</span>}
        </span>
        {destination && <DestinationAvatars key={`${expectedAccount}/${destination.id}`} rpc={rpc}
          account={expectedAccount!} destination={destination} descriptionId={audienceId} />}
        <span className="pa-journal__destination-chevron" aria-hidden="true" />
      </button>}
    </footer>
    {choosing && <div className="pa-journal__sheet-body">
      {list ? <ul className="pa-journal__destinations" aria-label="Grain destinations">
        {list.destinations.map(item => <li key={item.id}>
          <DestinationOption key={list.accountDid} rpc={rpc} account={list.accountDid} item={item}
            selected={destination?.id === item.id} onChoose={item => void choose(item)} />
        </li>)}
      </ul> : <Alert role="status">{destinationError || (accountHandle
        ? 'Loading Grain destinations…' : 'Sign in to Grain to choose where to post.')}</Alert>}
    </div>}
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
    {failure && <Alert variant="destructive" className="pa-journal__read-notice"><span>{failure}</span>
      <Button type="button" variant="ghost" onClick={() => setRetry(value => value + 1)}>Try again</Button>
    </Alert>}
    {!albums && !failure && <p className="pa-journal__quiet-text" role="status">Loading albums…</p>}
    {!failure && visible?.length === 0 && <EmptyStatePanel>No albums here.</EmptyStatePanel>}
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

function LibraryView({ rpc, choices, initialView }: {
  rpc: Rpc; choices: LibraryChoices; initialView: string;
}) {
  const [currentIndex, setCurrentIndex] = useState<{ library: string; index: PhotoIndex }>();
  const [view, setView] = useState(initialView);
  const [savingView, setSavingView] = useState(false);
  const [viewError, setViewError] = useState('');
  const [albumLibrary, setAlbumLibrary] = useState<PhotoLibrary | null>(null);
  const combined = view === bothLibraries;
  const bothAvailable = !!combinedLibraries(choices.libraries);
  const library = albumLibrary?.id ?? view;
  const index = currentIndex?.library === library ? currentIndex.index : null;
  const [retryIndex] = useState(() => new EventTarget());
  const [album, setAlbum] = useState<PhotoAlbum | null>(null);
  const [origin, setOrigin] = useState<{ id: string; name: string } | null>(null);
  const [picker, setPicker] = useState(false);
  const [apps, setApps] = useState<{ id: string; name: string; count: number }[]>([]);
  const [moreApps, setMoreApps] = useState(false);
  const [originRevision, setOriginRevision] = useState(0);
  const [appPages, setAppPages] = useState(1);
  const [coverage, setCoverage] = useState<'loading' | 'partial' | 'complete' | 'error'>('loading');
  const [pendingApps, setPendingApps] = useState(0);
  const [retryApps, setRetryApps] = useState(0);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const pickerRoot = useRef<HTMLDivElement>(null);
  const pickerId = useId();
  const [albumsOpen, setAlbumsOpen] = useState(false);
  const [folders, setFolders] = useState<PhotoAlbum[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const albumsButton = useRef<HTMLButtonElement>(null);
  const makeButton = useRef<HTMLButtonElement>(null);
  const headerFocus = useRef<'back' | 'albums' | null>(null);
  const [selected, setSelected] = useState<Selection[]>([]);
  const [composing, setComposing] = useState(false);
  const [title, setTitle] = useState('');
  const [words, setWords] = useState('');
  const [shared, setShared] = useState<{ destination: Destination; url: string | null } | null>(null);
  const receiptNotice = useRef<HTMLDivElement>(null);
  useEffect(() => { if (shared) receiptNotice.current?.focus({ preventScroll: true }); }, [shared]);
  const reducedMotion = useReducedMotion();
  const order = useMemo(() => new Map(selected.map((photo, index) => [photoIdentity(photo), index + 1])), [selected]);

  useEffect(() => {
    const controller = new AbortController();
    void observeIndex(() => rpc.call('photoIndexStatus', { library }),
      index => setCurrentIndex({ library, index }), controller.signal, retryIndex);
    return () => controller.abort();
  }, [rpc, library, retryIndex]);

  const canFilter = !combined && index?.savedFromSupported && !albumsOpen && (!album || album.id === 'smart:all');
  const filter = canFilter ? origin : null;
  useEffect(() => {
    if (!picker) return;
    function dismiss(event: PointerEvent) {
      if (pickerRoot.current && !event.composedPath().includes(pickerRoot.current)) setPicker(false);
    }
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [picker]);

  useEffect(() => {
    if (!canFilter || (!picker && !origin)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const found = [];
      try {
        for (let page = 0; page < appPages; page++) {
          const result = unwrap(await rpc.call('photoSavedFrom', { library, offset: page * 100, limit: 100 }));
          if (!active) return;
          found.push(...result.apps);
          if (!result.more || page + 1 === appPages) {
            setApps(found);
            setOriginRevision(result.revision);
            setMoreApps(result.more);
            setPendingApps(result.pending);
            setCoverage(result.failed ? 'error' : result.complete ? 'complete' : 'partial');
            if (!result.complete) timer = setTimeout(read, result.failed ? 60_000 : 4000);
            break;
          }
        }
      } catch { if (active) setCoverage('error'); }
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [rpc, library, canFilter, picker, origin, appPages, retryApps, index?.updatedAt]);

  async function changeView(next: string) {
    setSavingView(true);
    setViewError('');
    try {
      unwrap(await rpc.call('saveJournalLibrary', { library: next }));
      setOrigin(null);
      setApps([]);
      setAppPages(1);
      setCoverage('loading');
      setView(next);
    } catch (error) {
      setViewError(error instanceof JournalError ? error.message : 'Could not save the Journal library filter.');
    } finally {
      setSavingView(false);
    }
  }

  function closeFilters() {
    setPicker(false);
    pickerButton.current?.focus({ preventScroll: true });
  }

  function chooseApp(app: typeof origin) {
    setOrigin(app);
    closeFilters();
  }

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
    setPicker(false);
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
    } else if (albumLibrary) {
      setAlbumLibrary(null);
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
    if (!albumsOpen && !album) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || picker) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('dialog') || root.current?.querySelector('dialog[open]')
        || target !== document.body && !root.current?.contains(target)) return;
      event.preventDefault();
      back();
    }
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [albumsOpen, album, albumLibrary, folders.length, picker]);

  const gathering = index && isGathering(index) && !index.updatedAt;
  const notice = indexNotice(index);
  const folder = folders.at(-1);
  const heading = albumsOpen ? folder?.name ?? albumLibrary?.name ?? 'Albums' : album?.name ?? 'All Photos';
  const appCount = filter ? apps.find(app => app.id === filter.id)?.count ?? 0 : null;
  const count = albumsOpen ? null : appCount ?? (album ? album.count : index?.total);
  const mixedSelection = selected.some(photo => photo.library !== selected[0].library);
  const libraryChoices = !album && choices.libraries.length > 1;
  const viewName = libraryChoices ? combined ? 'Both Libraries' : choices.libraries.find(item => item.id === view)?.name : null;
  const appStatus = coverage === 'error'
    ? apps.length ? 'App results may be incomplete.' : 'Couldn’t load saved apps.'
    : coverage === 'loading' ? 'Loading saved apps…'
      : pendingApps > 0
        ? `Checking app history for ${pendingApps.toLocaleString()} ${pendingApps === 1 ? 'item' : 'items'}. The first check takes longer for large libraries.`
        : 'Checking which apps saved your photos. The first check takes longer for large libraries.';
  const showCount = count != null && !gathering && (count > 0 || (!notice && (!filter || coverage === 'complete')));
  const meta = [showCount ? `${count.toLocaleString()} ${count === 1 ? 'item' : 'items'}` : null,
    !albumsOpen && viewName, filter && `Saved from ${filter.name}`].filter(Boolean).join(' · ');

  function retrySavedApps() {
    pickerButton.current?.focus({ preventScroll: true });
    setCoverage('loading');
    setRetryApps(n => n + 1);
  }

  return <div className="pa-journal__library" ref={root}>
    <header className="pa-journal__header">
      <div className="pa-journal__heading">
        {(albumsOpen || album) && <button className="pa-journal__quiet pa-journal__back" type="button" ref={backButton} onClick={back}>
          {albumsOpen && !folder && !albumLibrary ? 'Close' : '‹ Back'}
        </button>}
        <h1 className="pa-journal__serif">{heading}</h1>
        {meta && <p className="pa-journal__meta">{meta}</p>}
      </div>
      {!albumsOpen && (!album || canFilter) && <div className="pa-journal__actions">
        {!album && <button className="pa-journal__pill" type="button" ref={albumsButton} disabled={savingView} onClick={browseAlbums}>Albums</button>}
        {(libraryChoices || canFilter) && <div ref={pickerRoot} onBlur={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPicker(false);
        }} onKeyDown={event => {
          if (event.key !== 'Escape' || !picker) return;
          event.preventDefault();
          event.stopPropagation();
          closeFilters();
        }}>
          <button type="button" className="pa-journal__pill pa-journal__filters-trigger" aria-label="Filters" title="Filters"
            aria-expanded={picker} aria-controls={pickerId} aria-disabled={savingView}
            ref={pickerButton} onClick={() => { if (!savingView) setPicker(!picker); }}>
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </button>
          <div id={pickerId} className="pa-journal__filters" role="group" aria-label="Journal filters" hidden={!picker}>
            {picker && <>
              {libraryChoices && <div className="pa-journal__filter-group" role="group" aria-label="Library">
                <p>Library</p>
                {[...(bothAvailable ? [{ id: bothLibraries, name: 'Both Libraries', kind: 'both' }] : []), ...choices.libraries].map(item =>
                  <FilterChoice key={item.id} icon="BookImage"
                    label={item.name} active={view === item.id} disabled={savingView} onClick={() => {
                      closeFilters();
                      if (view !== item.id) void changeView(item.id);
                    }} />)}
              </div>}
              {canFilter && <div className="pa-journal__filter-group" role="group" aria-label="Saved from">
                <p>Saved from</p>
                {coverage !== 'complete' && <div className="pa-journal__app-status" data-failed={coverage === 'error' || undefined}>
                  <small role="status">{appStatus}</small>
                  {coverage === 'error' && <button type="button" className="pa-journal__app-retry" onClick={retrySavedApps}>
                    <Icon name="RotateCcw" aria-hidden="true" />
                    Retry
                  </button>}
                </div>}
                <FilterChoice icon="AppWindow" label="All apps" active={!filter} onClick={() => chooseApp(null)} />
                {apps.map(app => <FilterChoice key={app.id} icon="AppWindow" active={filter?.id === app.id}
                  label={apps.some(other => other.name === app.name && other.id !== app.id) ? `${app.name} (${app.id})` : app.name}
                  onClick={() => chooseApp(app)} />)}
                {moreApps && <FilterChoice icon="MoreHorizontal" label="More apps" onClick={() => setAppPages(n => n + 1)} />}
                {coverage === 'complete' && !apps.length && <small>No saved apps found.</small>}
              </div>}
            </>}
          </div>
        </div>}
      </div>}
    </header>
    {viewError && <p className="pa-journal__quiet-text" role="alert">{viewError}</p>}

    {filter && !picker && coverage !== 'complete' && <p className="pa-journal__quiet-text" role="status">{appStatus}</p>}
    {shared && <div className="pa-journal__notice" role="status" tabIndex={-1} ref={receiptNotice}>
      <span>{shared.destination.kind === 'profile' ? 'Shared publicly.' : `Shared with ${shared.destination.name}.`}</span>
      {shared.url && <a className="pa-journal__quiet" href={shared.url} target="_blank" rel="noopener noreferrer">View gallery</a>}
      <button type="button" className="pa-journal__quiet" onClick={() => { setShared(null); (backButton.current ?? albumsButton.current)?.focus(); }}>Dismiss</button>
    </div>}
    {!index && <p className="pa-journal__quiet-text" role="status">Loading photos…</p>}
    {gathering && !notice && <div className="pa-journal__progress">
      <span id="pa-journal-index-label" role="status">{indexProgress(index)}</span>
      <progress aria-labelledby="pa-journal-index-label" max={index.total || undefined}
        value={index.total ? Math.min(index.indexed, index.total) : undefined} />
    </div>}
    {(notice === 'refresh-failed' || notice === 'load-failed') && <Alert
      className="pa-journal__read-notice mx-3" variant={notice === 'load-failed' ? 'destructive' : 'default'}
      role={notice === 'refresh-failed' ? 'status' : 'alert'}>
      <span>{notice === 'refresh-failed' ? 'Couldn’t check for new photos.' : 'Couldn’t open your photos.'}</span>
      <Button type="button" variant="ghost" onClick={retry}>Try again</Button>
    </Alert>}
    {notice === 'reconnect' && <Alert variant="destructive" className="pa-journal__read-notice mx-3">
      <span>Reconnect Apple in iCloud settings.</span>
      <Button asChild variant="outline"><a href={settingsLink}>Open iCloud settings</a></Button>
    </Alert>}
    {albumsOpen && combined && !albumLibrary ? <div className="pa-journal__actions pa-journal__album-libraries">
      {choices.libraries.map(item => <button type="button" className="pa-journal__pill" key={item.id} onClick={() => {
        setAlbumLibrary(item);
        backButton.current?.focus({ preventScroll: true });
      }}>{item.name}</button>)}
    </div> : albumsOpen ? <Albums key={library} rpc={rpc} library={library} parent={folder?.id ?? null} onOpen={next => {
      if (next.kind === 'folder') {
        setFolders(trail => [...trail, next]);
        backButton.current?.focus({ preventScroll: true });
      } else {
        setAlbum(next);
        setAlbumsOpen(false);
        headerFocus.current = 'back';
      }
    }} />
      : index && (!notice || notice === 'refresh-failed' || index.indexed > 0) && <JournalGrid key={JSON.stringify([library, album?.id, filter?.id])} savedFrom={filter?.id} originRevision={originRevision} appCount={appCount} partial={!!filter && coverage !== 'complete'}
        rpc={rpc} library={library} album={album?.id ?? null} index={index} selection={order} onToggle={toggle} />}

    <AnimatePresence>
      {!albumsOpen && selected.length > 0 && <motion.div className="pa-journal__tray" role="region" aria-label="Selected photos"
        initial={reducedMotion ? false : { opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
        exit={reducedMotion ? undefined : { opacity: 0, y: 16 }} transition={spring}>
        <span className="pa-journal__tray-thumbs" aria-hidden="true">
          {selected.slice(0, 4).map(photo => <Preview key={photoIdentity(photo)} photo={photo} decorative />)}
        </span>
        <span className="pa-journal__tray-count">{selected.length.toLocaleString()} {selected.length === 1 ? 'photo' : 'photos'}{selected.length === GALLERY_LIMIT ? ' · limit reached' : ''}</span>
        <button type="button" className="pa-journal__tray-clear" onClick={() => setSelected([])}>Clear</button>
        {mixedSelection
          ? <span className="pa-journal__tray-hint" role="status">Choose photos from one library per gallery.</span>
          : <button type="button" className="pa-journal__tray-make" ref={makeButton} onClick={() => setComposing(true)}>Make a gallery</button>}
      </motion.div>}
    </AnimatePresence>

    {composing && selected.length > 0 && <Compose rpc={rpc} photos={selected} title={title} words={words}
      setTitle={setTitle} setWords={setWords} onClose={closeCompose} onShared={(destination, url) => {
        setComposing(false); setSelected([]); setTitle(''); setWords(''); setShared({ destination, url });
      }} />}
  </div>;
}

function FilterChoice({ icon, label, active, disabled, onClick }: {
  icon: string; label: string; active?: boolean; disabled?: boolean; onClick(): void;
}) {
  return <button type="button" className="pa-journal__filter-choice" aria-pressed={active} disabled={disabled} onClick={onClick}>
    <Icon name={icon} fallback="AppWindow" aria-hidden="true" />
    <span>{label}</span>
    {active && <Icon name="Check" aria-hidden="true" />}
  </button>;
}

export function JournalPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const [choices, setChoices] = useState<LibraryChoices>();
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
        setChoices(result);
      } catch (error) {
        if (active) setFailure(error instanceof JournalError ? error.message : 'Your photo libraries couldn’t be opened.');
      }
    })();
    return () => { active = false; };
  }, [rpc, retry]);

  if (choices?.selected) return <MotionConfig reducedMotion="user">
    <div className="pa-journal"><LibraryView rpc={rpc} choices={choices} initialView={choices.selected} /></div>
  </MotionConfig>;

  const configured = status?.apple === 'shared';
  const showRecovery = !!failure || !!status && !configured || choices?.selected === null;
  const message = status?.apple === 'disconnected' ? 'Connect your Apple account in iCloud settings.'
    : status?.apple === 'unavailable' ? 'Enable or update the iCloud plugin in Settings.'
      : 'No photo library was found in iCloud.';
  return <div className="pa-journal"><div className="pa-journal__entry">
    {showRecovery ? <>
      {failure ? <Alert variant="destructive">{failure}</Alert> : <EmptyState message={message} className="justify-center" />}
      <div className="flex flex-wrap justify-center gap-2">
        <Button asChild><a href={settingsLink}>Open iCloud settings</a></Button>
        <Button type="button" variant="ghost" onClick={() => setRetry(value => value + 1)}>Try again</Button>
      </div>
    </> : <p role="status">Loading photos…</p>}
  </div></div>;
}
