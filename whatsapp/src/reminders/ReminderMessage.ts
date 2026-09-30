import type { ServiceClock } from "../time/ServiceClock.js";
import { VerseBook } from "./VerseBook.js";
import type { DueReminder, PublishedNotice, ReminderKind } from "./types.js";

/**
 * O texto da mensagem. Classe pura: recebe o relógio, não olha o banco nem a
 * rede — o que a torna verificável sem nada ligado.
 */
export class ReminderMessage {
  constructor(
    private readonly clock: ServiceClock,
    private readonly verses: VerseBook = new VerseBook(),
    appUrl: string | null = null,
  ) {
    // Tira a barra final aqui, e não em quem chama: o Env normaliza, mas esta
    // classe também é construída direto (rota de teste, verificações), e uma
    // barra sobrando vira `https://app//servant`.
    this.appUrl = appUrl?.replace(/\/+$/, "") || null;
  }

  /** Endereço público do app, já sem barra final. */
  private readonly appUrl: string | null;

  build(reminder: DueReminder, kind: ReminderKind): string {
    // Só a hora. "amanhã"/"hoje" já situa o dia, e a data por extenso ao lado
    // repetia a mesma informação em outro formato.
    const { hora } = this.clock.describeParts(reminder.service);
    const dia = kind === "day_before" ? "*amanhã*" : "*hoje*";
    const abertura = `Você está escalado(a) ${dia}, às *${hora}*.`;

    // A semente é a própria mensagem: mesmo lembrete, mesmo versículo. Ver
    // VerseBook para por que não é sorteio de verdade.
    //
    // No aviso de 2 horas, passamos o versículo da véspera como `avoid`: a
    // pessoa recebe os dois em menos de um dia, e o texto repetido pareceria
    // falha de sistema.
    const seed = (k: ReminderKind) => `${reminder.dateId}:${reminder.servantId}:${k}`;
    const versiculo = kind === "day_before"
      ? this.verses.pick(seed("day_before"))
      : this.verses.pick(seed("two_hours"), this.verses.pick(seed("day_before")));

    return [
      `Olá, ${primeiroNome(reminder.servantName)}!`,
      abertura,
      ``,
      // O título diz o que é aquele dia — Santa Ceia, conferência. Sem ele, a
      // linha some: "Evento: " vazio pareceria dado faltando.
      ...(reminder.dateTitle ? [`*Evento:* ${reminder.dateTitle}`] : []),
      `*Ministério:* ${reminder.ministryName}`,
      `*Setor:* ${reminder.sectorName}`,
      ``,
      // O versículo vem depois da informação prática. Antes, a pessoa teria
      // que passar por ele para achar o horário.
      `_"${versiculo.text}"_`,
      `— *${versiculo.reference}*`,
      // A linha do link só existe se houver endereço configurado: link
      // quebrado é pior que link nenhum.
      ...(this.appUrl ? [``, `Para mais detalhes, acesse sua conta:`, `${this.appUrl}/servant`] : []),
      ...this.comoEntrar(reminder.churchUsername, reminder.servantUsername),
      ``,
      `_Mensagem automática do ScaleFlow._`,
    ].join("\n");
  }

  /**
   * Aviso de escala publicada. Vai para **todo o setor**, inclusive quem ainda
   * não tem data — o pedido é justamente que preencham.
   *
   * Por isso não fala em "você está escalado": a maioria de quem recebe ainda
   * não está.
   *
   * O link abre **esta** escala, com o nome do servo já escolhido
   * (`?servantId=`). Antes ia para a aba de próximas escalas do painel, e a
   * pessoa ainda tinha que entrar, achar a escala e se achar na lista.
   *
   * Escala pública não pede login, então explicar como entrar só atrapalharia.
   * Na privada a página exige sessão e ignora o `servantId` — ali a instrução
   * de login continua sendo o caminho.
   */
  buildPublished(notices: PublishedNotice[]): string {
    const [primeiro] = notices;
    if (!primeiro) throw new Error("aviso de escala publicada sem escala");

    const versiculo = this.verses.pick(`${primeiro.scheduleId}:${primeiro.servantId}:published`);
    // Uma privada basta para explicar o login: o mesmo link de uma pública ao
    // lado não pede, mas a instrução não atrapalha quem não precisar dela.
    const algumaPrivada = notices.some((n) => n.visibility === "private");
    const login = algumaPrivada
      ? this.comoEntrar(primeiro.churchUsername, primeiro.servantUsername)
      : [];

    const rodape = [
      ``,
      `_"${versiculo.text}"_`,
      `— *${versiculo.reference}*`,
      ``,
      `_Mensagem automática do ScaleFlow._`,
    ];

    if (notices.length === 1) {
      return [
        `Olá, ${primeiroNome(primeiro.servantName)}!`,
        `A escala *${primeiro.scheduleName}* já está aberta${this.periodo(primeiro)}.`,
        ``,
        `*Ministério:* ${primeiro.ministryName}`,
        `*Setor:* ${primeiro.sectorName}`,
        ``,
        `Informe os dias em que você pode servir:`,
        ...(this.appUrl ? [this.linkDaEscala(primeiro)] : []),
        ...login,
        ...rodape,
      ].join("\n");
    }

    // Quem serve em mais de um setor recebe uma mensagem só, com um bloco por
    // escala. Várias mensagens seguidas do mesmo número, quase iguais, são
    // ruído para quem lê e rajada para a Meta.
    const blocos = notices.flatMap((n) => [
      ``,
      `*${n.scheduleName}*`,
      `${n.ministryName} · ${n.sectorName}${this.periodo(n)}`,
      ...(this.appUrl ? [this.linkDaEscala(n)] : []),
    ]);

    return [
      `Olá, ${primeiroNome(primeiro.servantName)}!`,
      `${notices.length} escalas suas já estão abertas:`,
      ...blocos,
      ``,
      `Informe em cada uma os dias em que você pode servir.`,
      ...login,
      ...rodape,
    ].join("\n");
  }

  /** A escala certa, com o nome do servo já escolhido. Ver `buildPublished`. */
  private linkDaEscala(notice: PublishedNotice): string {
    return `${this.appUrl}/escala/${notice.shareLink}?servantId=${notice.servantId}`;
  }

  /**
   * Como entrar na conta.
   *
   * Anda junto do link, e some junto com ele: sem endereço para abrir,
   * explicar o login é instrução para lugar nenhum.
   *
   * O `@` é o que decide a tela. Quem cadastrou e-mail entra com ele e a
   * senha, e pronto. Quem entra pelo nome de usuário precisa dizer de qual
   * igreja é, porque `maria` só é única dentro de uma igreja — e o username da
   * igreja é o único dado do login que o servo não tem como adivinhar. O
   * formulário só sabe dizer "peça ao líder se não souber"; escrevê-lo aqui
   * tira esse pedido do caminho.
   */
  private comoEntrar(churchUsername: string, servantUsername: string | null): string[] {
    if (!this.appUrl) return [];

    // Sem username não dá para nomeá-lo, e inventar um seria pior que omitir:
    // a pessoa tentaria entrar com um dado que não existe. Aí a linha só diz
    // o que o formulário vai pedir, que continua sendo verdade.
    const porUsuario = servantUsername
      ? `Ou pelo usuário: *${servantUsername}*, igreja *${churchUsername}*, e sua senha.`
      : `Pelo nome de usuário, o app pede também a igreja — a sua é *${churchUsername}*.`;

    return [
      ``,
      `*Como entrar:* se você cadastrou e-mail, use o e-mail e a senha.`,
      porUsuario,
    ];
  }

  /** `, com 12 datas entre 06/09 e 28/09` — ou vazio, se a escala não tem data. */
  private periodo({ dateCount, firstDate, lastDate }: PublishedNotice): string {
    if (dateCount === 0) return "";
    const dia = (iso: string) => iso.slice(8, 10) + "/" + iso.slice(5, 7);
    const quantas = `${dateCount} ${dateCount === 1 ? "data" : "datas"}`;
    return dateCount === 1
      ? `, com ${quantas} em ${dia(firstDate)}`
      : `, com ${quantas} entre ${dia(firstDate)} e ${dia(lastDate)}`;
  }
}

/**
 * Só o primeiro nome na saudação. "Olá, Maria!" soa como gente; "Olá, Maria
 * Aparecida da Silva Souza!" soa como cobrança de banco.
 */
function primeiroNome(nome: string): string {
  return nome.trim().split(/\s+/)[0] ?? nome;
}
