// R5: carry out a planned restore. The browser's API is passed in, so this runs in tests too.

/**
 * Puts `planned` in place with `move`. An open tab can close while a layout is being restored; its page is then
 * opened again with `open`, since the layout still wants it.
 */
async function moveOrOpen(planned, api, move, open) {
  if (planned.tabId !== null) {
    try {
      return { ...(await move(planned.tabId)), moved: true };
    } catch (error) {
      const stillOpen = await api.tabs.get(planned.tabId).then(() => true, () => false);
      if (stillOpen) throw error;
    }
  }
  return { ...(await open(planned.url)), moved: false };
}

/**
 * Rebuilds the windows from planRestore. One tab that cannot be placed does not stop the rest: it goes to `failed`,
 * as does a group that cannot be made.
 */
export async function restoreWindows(windows, api) {
  const outcome = { windows: 0, opened: 0, moved: 0, failed: [] };

  for (const { items } of windows) {
    let windowId = null;

    const place = async (planned) => {
      try {
        const { id, moved } = await (windowId === null
          ? moveOrOpen(planned, api, (tabId) => newWindow({ tabId }), (url) => newWindow({ url }))
          : moveOrOpen(planned, api, moveIn, openIn));
        if (moved) outcome.moved += 1;
        else outcome.opened += 1;
        await api.tabs.update(id, { pinned: planned.pinned });
        return id;
      } catch (error) {
        outcome.failed.push({ what: planned.url, error: String(error) });
        return null;
      }
    };
    // The first tab that can be placed makes the window
    const newWindow = async (first) => {
      const created = await api.windows.create({ ...first, focused: false });
      windowId = created.id;
      outcome.windows += 1;
      return { id: created.tabs[0].id };
    };
    const moveIn = async (id) => {
      await api.tabs.move(id, { windowId, index: -1 });
      return { id };
    };
    const openIn = (url) => api.tabs.create({ windowId, url, active: false });

    for (const item of items) {
      if (item.kind === 'tab') {
        await place(item);
        continue;
      }
      const tabIds = [];
      for (const planned of item.tabs) {
        const id = await place(planned);
        if (id !== null) tabIds.push(id);
      }
      if (!tabIds.length) continue;
      try {
        const groupId = await api.tabs.group({ tabIds, createProperties: { windowId } });
        await api.tabGroups.update(groupId, { title: item.title, color: item.color, collapsed: item.collapsed });
      } catch (error) {
        outcome.failed.push({ what: `group ${item.title}`, error: String(error) });
      }
    }
  }
  return outcome;
}
