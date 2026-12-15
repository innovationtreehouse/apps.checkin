import { netReservationChanges, type Notice, type NoticeKind } from '../reservationNetting';

const A = 1;
const B = 2;
const C = 3;

/** Notices one minute apart, in the order given. */
function notices(...steps: Array<[NoticeKind, number]>): Notice[] {
    return steps.map(([kind, programId], i) => ({ kind, programId, createdAt: new Date(Date.UTC(2027, 6, 1, 20, i)) }));
}

describe('netReservationChanges: one test per row of the netting table', () => {
    it('reserved A → reserved on A', () => {
        expect(netReservationChanges(notices(['RESERVED', A]))).toEqual([{ kind: 'reserved', programId: A }]);
    });

    it('released A → released from A', () => {
        expect(netReservationChanges(notices(['RELEASED', A]))).toEqual([{ kind: 'released', programId: A }]);
    });

    it('released A, reserved B → moved from A to B', () => {
        expect(netReservationChanges(notices(['RELEASED', A], ['RESERVED', B]))).toEqual([{ kind: 'moved', fromProgramId: A, toProgramId: B }]);
    });

    it('released A, reserved B, released B, reserved C → moved from A to C', () => {
        expect(netReservationChanges(notices(['RELEASED', A], ['RESERVED', B], ['RELEASED', B], ['RESERVED', C])))
            .toEqual([{ kind: 'moved', fromProgramId: A, toProgramId: C }]);
    });

    it('reserved A, released A → nothing', () => {
        expect(netReservationChanges(notices(['RESERVED', A], ['RELEASED', A]))).toEqual([]);
    });

    it('released A, reserved B, released B, reserved A → nothing', () => {
        expect(netReservationChanges(notices(['RELEASED', A], ['RESERVED', B], ['RELEASED', B], ['RESERVED', A]))).toEqual([]);
    });
});

describe('netReservationChanges beyond the table', () => {
    it('orders by createdAt, not by the order it is given', () => {
        const [released, reserved] = notices(['RELEASED', A], ['RESERVED', B]);
        expect(netReservationChanges([reserved, released])).toEqual([{ kind: 'moved', fromProgramId: A, toProgramId: B }]);
    });

    it('reads a move written in one transaction, both notices stamped the same instant, as a move', () => {
        const at = new Date(Date.UTC(2027, 6, 1, 20));
        expect(netReservationChanges([
            { kind: 'RELEASED', programId: A, createdAt: at },
            { kind: 'RESERVED', programId: B, createdAt: at },
        ])).toEqual([{ kind: 'moved', fromProgramId: A, toProgramId: B }]);
    });

    it('lists runs one by one when the change is not a single move', () => {
        expect(netReservationChanges(notices(['RESERVED', A], ['RESERVED', B]))).toEqual([
            { kind: 'reserved', programId: A },
            { kind: 'reserved', programId: B },
        ]);
    });

    it('is empty with no notices', () => {
        expect(netReservationChanges([])).toEqual([]);
    });
});
