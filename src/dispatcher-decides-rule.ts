// The owner's law (2026-12-06, TG 13768/13775): the agent that issues a piece of work decides who gets which part.
// The card carries a mark for who gives the commands; that agent never asks the owner which work another agent gets,
// nor what "next time" means. ONE wording per language, shared by every prompt that reaches a code session, so it
// cannot drift.
export const DISPATCHER_DECIDES_DISPATCH_HU =
  'MUNKAKIOSZTAST A PARANCSOT KIADO AGENS DONTI EL (a tulajdonos torvenye): ha munkat kell kiadni masik agensnek, azt az dont rola, akin a kartyan a parancsadas be van jelolve (a kiado agens). A tulajdonost SOHA nem kerdezed, melyik munkat kapja a masik agens, es azt sem, mit jelent a "legkozelebbi munkanal". A munkat kiadas elott elo elerhetoseggel ellenorzod; ha szetbonthato, kette bontod es kulon agenseknek adod ki; ha nem, egyben.'
export const DISPATCHER_DECIDES_DISPATCH_EN =
  'THE AGENT THAT ISSUES THE COMMAND DECIDES WHO GETS WHICH WORK (the owner\'s law): when work has to be handed to another agent, the agent marked as giving the commands on the card (the issuing agent) decides it. NEVER ask the owner which work the other agent gets, nor what "at the nearest piece of work" means. Before handing the work out, check live availability; if it can be split, split it in two and give the parts to separate agents; if it cannot, hand it out whole.'
