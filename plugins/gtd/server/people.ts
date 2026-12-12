import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { noteOperationId } from '../core/operation-id.ts';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { avatarLookup, avatarSave, bioText, peopleListInput, personReference } from '../person-contract.ts';
import { PersonLookup } from '../core/person-lookup.ts';
import { researchPersonBio } from '../core/person-bio.ts';
import { panelHref, recordDestination } from '../app-routes.ts';
import { peopleOperations } from '../application/people-operations.ts';
import { obsidianNoteLink, peopleFolderNotes, personNoteTarget, personNotes } from '../adapters/person-notes.ts';
import { bioResearcher, citable, photoSettingsKey, publicLinks } from '../adapters/person-services.ts';
import { areaRoleOwners, roleOwnerTitle, roleTarget } from '../adapters/people-catalog.ts';
import type { Gtd } from './compose.ts';
import { answerTool, toolText, type Handlers } from './answers.ts';
import { refusedWhileStopping, shuttingDown } from '../core/model.ts';

export function personSurface(guarded: BbPluginApi, gtd: Gtd) {
  const { settings, choices, writes, diagnose, inStepView, catalog, areaCatalog, peopleCatalog, ready, localProject, localArea, peopleFolder, people, profiles, configured, backendFor, imports, dependencies } = gtd;
  const lookup = new PersonLookup(dependencies?.avatarFetch ?? fetch, (stage, category) => guarded.log.warn(`GTD avatar_${stage} ${category}`),
    Date.now, dependencies?.publicRead);
  const notes = personNotes(guarded.sdk, guarded.log);
  const operations = peopleOperations({ ready, waiting: imports.waitingState, importWaiting: imports.importWaiting, people, profiles,
    scope: () => catalog.scope(), peopleFolder,
    areaOwners: areaRoleOwners({ areasReady: ready.areas, area: localArea, areas: () => areaCatalog.listed(), projects: () => catalog.store.list() }),
    involvedIn: owners => peopleCatalog.involvedIn(owners),
    settings: () => settings.get(), photoSettings: photoSettingsKey, notes, photos: lookup,
    research: bioResearcher(dependencies?.researchBio ?? researchPersonBio(guarded, dependencies?.publicRead, writes.lifetime)), publicLinks, citable,
    newId: () => randomUUID(), now: () => Date.now(), writes, noteOwner: path => peopleCatalog.store.byPath(path)?.id, noteTarget: personNoteTarget,
    roleTarget: roleTarget({ project: localProject, area: localArea }), hold: id => inStepView.hold(id, 'relationships'),
    peopleNotes: peopleFolderNotes({ configured, backendFor, log: guarded.log }), diagnose,
    roleOwner: roleOwnerTitle({ project: localProject, area: id => areaCatalog.resolve(id) }),
    links: { person: (source, id) => panelHref(recordDestination('people', source, id)),
      note: (path, selection) => obsidianNoteLink(choices.vaults, selection, path) },
    warn: line => guarded.log.warn(line) });
  guarded.agents.registerTool({
    name: 'gtd_draft_person_bio', parameters: personReference,
    description: 'On request, draft a short public bio for one exact GTD People note. Opens an editable review form with source links. Saves only after the user selects Save bio. Inspect the Obsidian receipt before retrying an unconfirmed save. If the bio is not saved, the form shows the user their reviewed text again, to save again where that can work or otherwise to copy; the tool answers once they have finished, so do not start another draft meanwhile.',
    async execute(input, context) {
      try {
        const result = await operations.reviewBio(input, context.signal, async payload => {
          const review = await guarded.ui.requestInput({ threadId: context.threadId, rendererId: 'person-bio',
            title: `Bio for ${posix.basename(input.id, '.md').slice(0, 120)}`, payload }, { signal: context.signal });
          return review.outcome === 'submitted' ? bioText.safeParse(review.value).data : undefined;
        }, noteOperationId);
        if (result.outcome === 'shutting_down') return { isError: true, content: [toolText(shuttingDown('no bio was drafted'))] };
        return { content: [toolText(result)] };
      } catch { return { isError: true, content: [toolText('The bio review did not complete. Open the People note before trying again.')] }; }
    },
  });
  guarded.agents.registerTool({
    name: 'gtd_read_person', description: 'Open a person by exact source and Person ID (or People note path) from the People directory or GTD relationships. Shows GTD\'s copy of their profile, with Obsidian offline: the page link, the Obsidian link when their note is there, the photo if any, and the version of the note it was copied from. Until GTD has copied the profiles, says the copy is waiting and why.',
    parameters: personReference, async execute(input, context) {
      try {
        const page = await operations.read(input, context.signal);
        if ('waiting' in page) return { content: [toolText(page)] };
        const { avatar, ...shown } = page;
        return { content: [toolText({ ...shown, avatar: avatar && { path: avatar.path, source: avatar.source } }),
          ...(avatar ? [{ type: 'image' as const, mimeType: avatar.mime, data: avatar.base64 }] : [])] };
      } catch { return { isError: true, content: [toolText('Could not open this person.')] }; }
    },
  });
  answerTool(guarded, {
    name: 'gtd_list_people', parameters: peopleListInput,
    description: 'List every Person GTD has, from its copy of their profiles, each with its Person ID and note path. Complete with Obsidian offline; includes a person whose note has gone, marked noteMissing. To filter, supply an exact Area source and ID from gtd_list_areas. Matches include people with roles in the Area or its assigned projects. Pass nextOffset as offset with the same filter to continue. Until GTD has copied the profiles, says the copy is waiting and why.' },
    (input) => operations.list(input), toolText('Could not load People.'));
  answerTool(guarded, {
    name: 'gtd_list_person_relationships', parameters: personReference,
    description: 'List every Area and project where a person has a role, by exact source and Person ID or People note path. Read-only and complete.' },
    (input, context) => operations.involvement(input, context.signal), toolText('Could not load related Areas and projects.'));
  guarded.agents.registerTool({
    name: 'gtd_lookup_person_avatar', description: 'On request, look up photos for an exact People note. Review source pages and thumbnails with the user and obtain their explicit choice before saving. Candidates expire.',
    parameters: avatarLookup, async execute(input, context) {
      try {
        const { candidates, providers, version } = await operations.findPhotos(input, context.signal);
        return { content: [toolText({ version, providers, candidates: candidates.map(({ thumbnail, ...candidate }) =>
          ({ ...candidate, ...('url' in thumbnail ? { thumbnail: thumbnail.url } : {}) })) }),
          ...candidates.flatMap(({ thumbnail }) => 'base64' in thumbnail ? [{ type: 'image' as const, mimeType: thumbnail.mime, data: thumbnail.base64 }] : [])] };
      } catch (error) {
        return { isError: true, content: [toolText(refusedWhileStopping(error)
          ? shuttingDown('the photo search was stopped', 'Search again once GTD is running.') : 'Could not start a photo search.')] };
      }
    },
  });
  guarded.agents.registerTool({
    name: 'gtd_save_person_avatar', description: 'Save only the explicitly chosen candidate or supplied PNG, JPEG, GIF or WebP image (base64, up to 1 MiB). Use the reviewed note version and two fresh UUIDs. If unconfirmed, inspect both Obsidian receipts before repeating.',
    parameters: avatarSave, async execute(input, context) {
      try { return { content: [toolText(await operations.savePhoto(input, context.signal))] }; }
      catch (error) {
        // Refused while GTD stops, nothing was sent. Any other failure may follow a save Obsidian was asked to make.
        return { isError: true, content: [toolText(refusedWhileStopping(error) ? shuttingDown('the photo was not saved', 'Check the People note before trying again.')
          : `The photo save was not confirmed. Inspect both Obsidian receipts (operation ${input.operationId}, attachment ${input.attachmentOperationId}) before repeating.`)] };
      }
    },
  });
  return { operations, rpc: {
      readPerson: (input, context) => operations.read(input, context.experimental_signal),
      readPersonPortrait: async input => operations.portrait(input),
      listPeople: async input => operations.list(input),
      resolvePeople: async input => operations.resolve(input),
      listPersonRelationships: (input, context) => operations.involvement(input, context.experimental_signal),
      draftPersonBio: (input, context) => operations.draftBio(input, context.experimental_signal),
      savePersonBio: (input, context) => operations.saveBio(input, context.experimental_signal),
      lookupPersonAvatar: (input, context) => operations.findPhotos(input, context.experimental_signal),
      savePersonAvatar: (input, context) => operations.savePhoto(input, context.experimental_signal),
  } satisfies Partial<Handlers> };
}
export type PeopleSurface = ReturnType<typeof personSurface>;
