/**
 * The observation log: its one writer and the reads of its family heads (ADR-0067). A module of its
 * own, because `connections` writes facts and `knowledge` writes the user model, and `knowledge`
 * imports `connections`.
 */
export {
  appendObservationFamilyMember,
  appendObservationFamilyMemberInTx,
  insertObservation,
  liveObservationHeadJoin,
  readObservationFamilyHeads,
  type AppendObservationFamilyMemberResult,
} from "./log";
