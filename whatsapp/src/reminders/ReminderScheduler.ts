import type { Clock, ServiceClock } from "../time/ServiceClock.js";
import { ReminderMessage } from "./ReminderMessage.js";
import { REMINDER_KINDS, type DueReminder, type PublishedNotice, type ReminderKind, type ReminderStore, type Sender } from "./types.js";

export interface SchedulerOptions {
  /** Quanto tempo depois do horário ainda vale enviar. */
  toleranceMinutes: number;
  lookbackHours: number;
  lookaheadHours: number;
  sendDelayMinMs: number;
  sendDelayMaxMs: number;
  /** Verdadeiro: decide tudo e registra, mas não envia. Para ensaiar em produção. */
  dryRun: boolean;
  /** Endereço público do app, para o link no fim da mensagem. */
  appUrl?: string | null;
  /**
   * Quanto tempo depois de publicada uma escala ainda vale avisar.
   *
   * Sem esta janela, o primeiro ciclo depois de subir o serviço avisaria de
   * toda escala publicada que existe — inclusive as de meses atrás.
   */
  publishedWindowHours?: number;
}

export interface TickResult {
  sent: number;
  failed: number;
  skipped: number;
  /** Vencem no futuro — não fazem nada agora, contam só para o log. */
  waiting: number;
}

/**
 * O laço. Recebe tudo pelo construtor e **não conhece** Baileys nem SQL: fala
 * com `ReminderStore`, `Sender` e `ServiceClock`.
 *
 * É o que permite verificar a regra difícil — "este aviso venceu?" — passando
 * um relógio falso, sem esperar as 09h nem conectar em nada.
 */
export class ReminderScheduler {
  private readonly message: ReminderMessage;

  constructor(
    private readonly store: ReminderStore,
    private readonly sender: Sender,
    private readonly clock: ServiceClock & Clock,
    private readonly options: SchedulerOptions,
    private readonly log: (line: string) => void = console.log,
  ) {
    this.message = new ReminderMessage(clock, undefined, options.appUrl ?? null);
  }

  async tick(): Promise<TickResult> {
    const result: TickResult = { sent: 0, failed: 0, skipped: 0, waiting: 0 };
    for (const kind of REMINDER_KINDS) {
      await this.processKind(kind, result);
    }
    await this.processPublished(result);
    return result;
  }

  /**
   * Avisos de escala publicada.
   *
   * Não passa por `decide()`: este aviso não tem horário para vencer. Ou a
   * escala foi publicada dentro da janela e o servo ainda não recebeu, ou não
   * há o que fazer — daí não existir estado "atrasado" aqui.
   *
   * Agrupa por pessoa: quem serve em mais de um setor recebe uma mensagem só
   * com todas as escalas abertas. O registro continua um por escala, então
   * cada uma é reservada e fechada separadamente — e uma escala que outra
   * instância já reservou simplesmente fica fora da mensagem.
   */
  private async processPublished(result: TickResult): Promise<void> {
    const janela = this.options.publishedWindowHours ?? 48;
    const avisos = await this.store.findPublishedNotices(janela);

    const porPessoa = new Map<string, PublishedNotice[]>();
    for (const notice of avisos) {
      const grupo = porPessoa.get(notice.userId);
      if (grupo) grupo.push(notice);
      else porPessoa.set(notice.userId, [notice]);
    }

    for (const grupo of porPessoa.values()) {
      const reservados: { notice: PublishedNotice; claimId: number }[] = [];
      for (const notice of grupo) {
        const claimId = await this.store.claimPublished(notice);
        if (claimId !== null) reservados.push({ notice, claimId });
      }
      if (reservados.length === 0) continue;
      await this.deliverPublished(reservados, result);
      await this.pace();
    }
  }

  private async deliverPublished(
    reservados: { notice: PublishedNotice; claimId: number }[],
    result: TickResult,
  ): Promise<void> {
    const notices = reservados.map((r) => r.notice);
    const [{ servantName, phone }] = notices;
    const escalas = notices.map((n) => n.scheduleName).join(", ");
    const texto = this.message.buildPublished(notices);
    try {
      if (this.options.dryRun) {
        this.log(`dry   published ${servantName} <${phone}> — ${escalas}`);
      } else {
        await this.sender.send(phone, texto);
        this.log(`sent  published ${servantName} — ${escalas}`);
      }
      for (const { claimId } of reservados) {
        await this.store.finish(claimId, "sent", this.options.dryRun ? "dry-run" : undefined);
      }
      result.sent += reservados.length;
    } catch (erro) {
      const motivo = erro instanceof Error ? erro.message : String(erro);
      for (const { claimId } of reservados) {
        await this.store.finish(claimId, "failed", motivo.slice(0, 500));
      }
      result.failed += reservados.length;
      this.log(`FAIL  published ${servantName} — ${motivo}`);
    }
  }

  private async processKind(kind: ReminderKind, result: TickResult): Promise<void> {
    const now = this.clock.now();
    const [fromDate, toDate] = this.dateWindow(now);
    const candidatos = await this.store.findCandidates(kind, fromDate, toDate);

    for (const reminder of candidatos) {
      const decisao = this.decide(reminder, kind, now);

      if (decisao === "waiting") {
        result.waiting++;
        continue;
      }

      // Reserva ANTES de enviar. Se outra instância já pegou, `claim` devolve
      // null e este processo simplesmente não mexe.
      const claimId = await this.store.claim(reminder, kind);
      if (claimId === null) continue;

      if (decisao === "late") {
        // RF05: aviso atrasado não sai. "Seu culto é em 2 horas" chegando
        // depois do culto destrói a confiança em todos os próximos.
        await this.store.finish(claimId, "skipped", "horário já passado quando o serviço processou");
        result.skipped++;
        this.log(`skip  ${kind} ${reminder.servantName} — atrasado`);
        continue;
      }

      await this.deliver(reminder, kind, claimId, result);
      await this.pace();
    }
  }

  private async deliver(
    reminder: DueReminder,
    kind: ReminderKind,
    claimId: number,
    result: TickResult,
  ): Promise<void> {
    const texto = this.message.build(reminder, kind);
    try {
      if (this.options.dryRun) {
        this.log(`dry   ${kind} ${reminder.servantName} <${reminder.phone}>`);
      } else {
        await this.sender.send(reminder.phone, texto);
        this.log(`sent  ${kind} ${reminder.servantName}`);
      }
      await this.store.finish(claimId, "sent", this.options.dryRun ? "dry-run" : undefined);
      result.sent++;
    } catch (erro) {
      // Falha de um não interrompe os demais (RF06). O motivo fica gravado,
      // porque "não chegou" sem explicação é indepurável.
      const motivo = erro instanceof Error ? erro.message : String(erro);
      await this.store.finish(claimId, "failed", motivo.slice(0, 500));
      result.failed++;
      this.log(`FAIL  ${kind} ${reminder.servantName} — ${motivo}`);
    }
  }

  /**
   * A decisão central desta spec.
   *
   * Janela, não igualdade: sem tolerância, um minuto de indisponibilidade
   * pularia o aviso para sempre; com tolerância grande demais, volta o
   * problema do aviso atrasado.
   */
  private decide(reminder: DueReminder, kind: ReminderKind, now: Date): "waiting" | "due" | "late" {
    const dueAt = this.clock.dueAt(reminder.service, kind).getTime();
    const agora = now.getTime();
    if (agora < dueAt) return "waiting";
    if (agora < dueAt + this.options.toleranceMinutes * 60_000) return "due";
    return "late";
  }

  /**
   * Recorte grosso por data, para a consulta não varrer o histórico.
   *
   * Um dia de folga de cada lado porque o aviso de véspera vence no dia
   * anterior ao culto, e o de 2 horas pode cair na madrugada do dia anterior.
   */
  private dateWindow(now: Date): [string, string] {
    const hora = 60 * 60 * 1000;
    const inicio = new Date(now.getTime() - (this.options.lookbackHours + 24) * hora);
    const fim = new Date(now.getTime() + (this.options.lookaheadHours + 24) * hora);
    return [inicio.toISOString().slice(0, 10), fim.toISOString().slice(0, 10)];
  }

  /**
   * Espaço entre mensagens — a fila.
   *
   * Os envios já eram em série; isto é o intervalo entre um e o próximo.
   * Rajada é o sinal mais forte de automação que existe, e o número usado é
   * pessoal: um ban leva junto a conta de verdade.
   *
   * Sorteado na faixa a cada envio, e a faixa é larga de propósito: um
   * intervalo *exato* é um padrão tão reconhecível quanto uma rajada. Dois
   * intervalos seguidos raramente se repetem entre 20 e 55 segundos.
   *
   * A fila mais longa não empurra ninguém para fora da tolerância: `decide()`
   * roda para todos com o mesmo `now`, capturado antes do primeiro envio.
   */
  private pace(): Promise<void> {
    if (this.options.dryRun) return Promise.resolve();
    const { sendDelayMinMs: min, sendDelayMaxMs: max } = this.options;
    const espera = max > min ? min + Math.random() * (max - min) : min;
    return new Promise((resolve) => setTimeout(resolve, espera));
  }
}
