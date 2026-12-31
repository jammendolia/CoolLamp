function requireCurrent(isCurrent) {
  if (isCurrent?.() !== true) throw Error('This Home changed. Open the group before continuing.');
}

const memberIds = reviewed => reviewed.members.map(member => member.id).filter(id => id !== reviewed.id);
const sameOrder = (first, second) => first.length === second.length && first.every((id, index) => id === second[index]);

export class SavedGroupChanges {
  constructor({ emptyGroups, deletion, enrollment, directory, refresh, onDissolved }) {
    Object.assign(this, { emptyGroups, deletion, enrollment, directory, refresh, onDissolved });
  }

  #currentRecord(record, isCurrent) {
    requireCurrent(isCurrent);
    const current = this.emptyGroups.entry(record.scope, record.id);
    if (!current || current.incarnation !== record.incarnation) throw Error('This saved group changed.');
    return current;
  }

  async prepareRemoval(reviewed, expectedMembers, { isCurrent } = {}) {
    requireCurrent(isCurrent);
    const remaining = memberIds(reviewed);
    if (!sameOrder(remaining, expectedMembers)) throw Error('The group changed. Review its lamps before removing one.');
    if (remaining.length) {
      await Promise.allSettled(remaining.map(id => this.refresh(id)));
      requireCurrent(isCurrent);
      const unavailable = remaining.find(id => {
        const lamp = this.directory.entry(id);
        return lamp?.accessSource !== 'personal' || lamp.status !== 'online' || !lamp.wifiAddress ||
          lamp.group?.leader !== reviewed.id || lamp.group?.incarnation !== reviewed.incarnation;
      });
      if (unavailable) {
        const name = reviewed.members.find(lamp => lamp.id === unavailable).name;
        throw Error('Connect ' + name + ' to Wi-Fi before moving the group.');
      }
    }
    return this.emptyGroups.prepare(reviewed.scope, { ...reviewed, remaining });
  }

  async finishRemoval(record, { isCurrent, onProgress = () => {} } = {}) {
    let current = this.#currentRecord(record, isCurrent);
    if (current.phase === 'preparing') {
      const target = { scope: current.scope, id: current.coordinatorId, incarnation: current.incarnation };
      onProgress('Releasing the lamps from the old group…');
      let reviewed;
      let result;
      if (await this.deletion.coordinatorIsIndependent(target, { isCurrent })) {
        reviewed = { ...target, members: [target.id, ...current.remaining].map(id => ({ id })) };
        result = { phase: 'dissolved', coordinatorStopped: true };
      } else {
        reviewed = await this.deletion.review(target, { isCurrent });
        const remaining = memberIds(reviewed);
        if (!reviewed.pending && !sameOrder(remaining, current.remaining)) {
          this.#currentRecord(current, isCurrent);
          this.emptyGroups.remove(current.scope, current.id);
          throw Error('The group changed before removal started. Review its lamps again.');
        }
        if (remaining.some(id => !current.remaining.includes(id))) {
          throw Error('The group gained or changed lamps. Review membership before continuing.');
        }
        result = await this.deletion.remove(reviewed, { isCurrent });
        if (result.phase !== 'dissolved' || !result.coordinatorStopped) {
          const waiting = result.pending.map(({ id }) => reviewed.members.find(member => member.id === id)?.name || id);
          return { status: 'pending', message: waiting.length
            ? 'Waiting for ' + waiting.join(', ') + ' to confirm. Continue the group change when they’re online.'
            : 'Continue the group change when the lamps are ready.' };
        }
      }
      current = this.#currentRecord(current, isCurrent);
      current = this.emptyGroups.finish(current.scope, current.id, current.incarnation);
      this.onDissolved(reviewed, result);
    }
    if (!current.remaining.length && !current.attempt) return { status: 'empty' };
    return this.resumeSetup(current, { isCurrent, onProgress });
  }

  saveAttempt(record, attempt, isCurrent) {
    const current = this.#currentRecord(record, isCurrent);
    return this.emptyGroups.saveAttempt(current.scope, current.id, attempt);
  }

  async resumeSetup(record, { isCurrent, onProgress = () => {}, retry = true } = {}) {
    let current = this.#currentRecord(record, isCurrent);
    let ids = current.remaining;
    if (current.attempt) {
      ids = current.attempt.ids;
      onProgress('Checking the new group…');
      const existing = await this.enrollment.checkCreation(current.attempt, { isCurrent });
      if (existing.status === 'ready') return this.#complete(current, existing, { isCurrent, onProgress, retry });
      current = this.#currentRecord(current, isCurrent);
      this.emptyGroups.clearAttempt(current.scope, current.id);
    }
    if (!retry) return { status: 'pending', message: 'Continue the group change to finish adding its lamps.' };
    if (!ids.length) return { status: 'empty' };
    onProgress('Checking the lamps for this group…');
    await Promise.allSettled(ids.map(id => this.refresh(id)));
    this.#currentRecord(current, isCurrent);
    const created = await this.enrollment.create(ids, {
      allowSingle: true, isCurrent, onProgress,
      beforeCreate: attempt => this.saveAttempt(current, { ...attempt, ids }, isCurrent)
    });
    current = this.#currentRecord(current, isCurrent);
    if (created.leaderStatus !== 'ready' || !current.attempt) {
      return { status: 'pending', message: 'The new timing lamp hasn’t confirmed the group. Continue the group change to check it.' };
    }
    const verified = await this.enrollment.checkCreation(current.attempt, { isCurrent });
    if (verified.status !== 'ready') return { status: 'pending', message: 'Continue the group change to check the new timing lamp.' };
    return this.#complete(current, verified, { isCurrent, onProgress, retry: false });
  }

  async #complete(record, confirmed, { isCurrent, onProgress, retry }) {
    const current = this.#currentRecord(record, isCurrent);
    const { ids } = current.attempt;
    if (confirmed.memberIds.some(id => !ids.includes(id))) throw Error('The new group has other lamps. Review it before continuing.');
    const missing = ids.filter(id => !confirmed.memberIds.includes(id));
    if (missing.length) {
      if (retry) {
        await Promise.allSettled(missing.map(id => this.refresh(id)));
        this.#currentRecord(current, isCurrent);
        await this.enrollment.add(confirmed.leaderId, missing, {
          expectedIncarnation: confirmed.incarnation, expectedMembers: confirmed.memberIds, isCurrent, onProgress
        });
        return this.resumeSetup(current, { isCurrent, onProgress, retry: false });
      }
      return { status: 'pending', message: 'Some lamps haven’t joined yet. Continue the group change when they’re online.' };
    }
    this.#currentRecord(current, isCurrent);
    if (!this.directory.setGroupName(confirmed.leaderId, confirmed.incarnation, current.name, { requireStorage: true })) {
      throw Error('Couldn’t save the group name. Continue the group change to try again.');
    }
    this.emptyGroups.remove(current.scope, current.id);
    return { status: 'ready', leaderId: confirmed.leaderId };
  }
}
