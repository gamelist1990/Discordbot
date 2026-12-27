import { Events, Interaction, StringSelectMenuInteraction, ButtonInteraction } from 'discord.js';
import { BotClient } from './BotClient.js';
import { CommandRegistry } from '../commands/CommandRegistry.js';
import { EnhancedSlashCommand } from '../../types/enhanced-command.js';
import { cooldownManager } from '../../utils/CooldownManager.js';
import { Logger } from '../../utils/Logger.js';
import { Event } from '../../types/events.js';
import { executeModalHandler } from '../../utils/Modal.js';
import { handleTodoSelectInteraction } from '../todo/TodoMessageManager.js';
import { antiCheatManager } from '../anticheat/AntiCheatManager.js';

/**
 * Discord イベントハンドラー
 */
export class EventHandler {
    private botClient: BotClient;
    private registry: CommandRegistry | null = null;

    constructor(botClient: BotClient) {
        this.botClient = botClient;
    }

    /**
     * CommandRegistry を設定
     */
    setRegistry(registry: CommandRegistry): void {
        this.registry = registry;
    }

    /**
     * すべてのイベントリスナーを登録
     */
    registerAll(): void {
        this.registerReadyEvent();
        this.registerInteractionCreateEvent();
        this.registerGuildEvents();
        this.registerMessageEvents();
        this.registerUserEvents();
        this.registerVoiceEvents();
        this.registerErrorEvents();
    }

    /**
     * Ready イベント(Bot が起動完了したとき)
     */
    private registerReadyEvent(): void {
        this.botClient.client.once(Events.ClientReady, (client) => {
            Logger.success(`🤖 Bot 起動完了: ${client.user.tag}`);
            Logger.info(`📊 サーバー数: ${client.guilds.cache.size}`);
            Logger.info(`👥 ユーザー数: ${client.users.cache.size}`);

            // EventManager経由でカスタムイベントも発火
            this.botClient.eventManager.emit(Event.READY, client);
        });
    }

    /**
     * ギルドイベント（サーバー参加/退出時）
     */
    private registerGuildEvents(): void {
        // サーバー参加時に自動的にコマンドをデプロイ
        this.botClient.client.on(Events.GuildCreate, async (guild) => {
            try {
                Logger.info(`🎉 新しいサーバーに参加: ${guild.name}`);
                Logger.info(`📝 コマンドを自動デプロイしています...`);
                
                const clientId = this.botClient.getClientId();
                const commandData = Array.from(this.botClient.commands.values()).map(cmd => cmd.data.toJSON());
                
                await this.botClient.client.rest.put(
                    `/applications/${clientId}/guilds/${guild.id}/commands`,
                    { body: commandData }
                );
                
                Logger.success(`✅ ${guild.name} にコマンドをデプロイしました`);
            } catch (error) {
                Logger.error(`❌ コマンドデプロイエラー (${guild.name}):`, error);
            }
        });

        // メンバー退出時: 参加していたプライベートチャットから削除し、通知を行う
        this.botClient.client.on(Events.GuildMemberRemove, async (member) => {
            try {
                const { joinLogManager } = await import('../join/JoinLogManager.js');
                await joinLogManager.handleMemberLeave(member);
            } catch (error) {
                Logger.debug('Failed to send member leave log:', error);
            }

            try {
                // 遅延インポートで PrivateChatManager を取得
                const { PrivateChatManager } = await import('../private-chat/PrivateChatManager.js');

                // そのギルドのすべてのチャットを検索し、該当ユーザーがメンバーであれば削除
                const chats = await PrivateChatManager.getChatsByGuild(member.guild.id);
                for (const chat of chats) {
                    try {
                        const members = await PrivateChatManager.getMembers(member.guild, chat.chatId);
                        if (members.includes(member.id)) {
                            await PrivateChatManager.removeMember(member.guild, chat.chatId, member.id);
                            // removeMember 内で通知を送るように実装済み
                        }
                    } catch (err) {
                        // 個別チャットの削除失敗はログにとどめる
                        Logger.warn(`Failed to remove member ${member.id} from chat ${chat.chatId}: ${String(err)}`);
                    }
                }
            } catch (error) {
                Logger.error('Error handling GuildMemberRemove:', error);
            }
        });

        this.botClient.client.on(Events.GuildMemberAdd, async (member) => {
            try {
                const { joinLogManager } = await import('../join/JoinLogManager.js');
                await joinLogManager.handleMemberJoin(member);
            } catch (error) {
                Logger.debug('Failed to send member join log:', error);
            }

            try {
                const { antiCheatManager } = await import('../anticheat/AntiCheatManager.js');
                await antiCheatManager.onGuildMemberAdd(member);
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on guildMemberAdd:', error);
            }
        });

        this.botClient.client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
            try {
                if (oldMember.partial || newMember.partial) {
                    return;
                }
                const { antiCheatManager } = await import('../anticheat/AntiCheatManager.js');
                await antiCheatManager.onGuildMemberUpdate(oldMember as any, newMember as any);
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on guildMemberUpdate:', error);
            }
        });
    }

    /**
     * InteractionCreate イベント（スラッシュコマンドが実行されたとき）
     */
    private registerInteractionCreateEvent(): void {
        this.botClient.client.on(Events.InteractionCreate, async (interaction: Interaction) => {
            // Handle Modal submissions (staff info など)
            if (interaction.isModalSubmit()) {
                if (interaction.customId.startsWith('corefeature:')) {
                    const { default: corePanelCommand } = await import('../../commands/staff/subcommands/corepanel.js');
                    await corePanelCommand.handleModalInteraction(interaction);
                    return;
                }
                await executeModalHandler(interaction);
                return;
            }

            // Handle SelectMenu and Button interactions (role panel)
            if (interaction.isStringSelectMenu() || interaction.isButton()) {
                await this.handleInteraction(interaction);
                return;
            }

            if (interaction.isMessageContextMenuCommand()) {
                const command = this.botClient.commands.get(interaction.commandName);
                if (!command) {
                    Logger.warn(`⚠️ 未登録のメッセージコマンド: ${interaction.commandName}`);
                    return;
                }

                try {
                    Logger.command(interaction.commandName, interaction.user.id, interaction.guildId || undefined);
                    await command.execute(interaction);
                } catch (error) {
                    Logger.error(`❌ メッセージコマンド実行エラー [${interaction.commandName}]:`, error);
                    const errorMessage = 'メディアの取得中にエラーが発生しました。';
                    if (interaction.replied || interaction.deferred) {
                        await interaction.editReply({ content: errorMessage, files: [] }).catch(() => {});
                    } else {
                        await interaction.reply({ content: errorMessage, ephemeral: true }).catch(() => {});
                    }
                }
                return;
            }

            // ...existing code...
            if (!interaction.isChatInputCommand()) return;

            const command = this.botClient.commands.get(interaction.commandName) as EnhancedSlashCommand;

            if (!command) {
                Logger.warn(`⚠️ 未登録のコマンド: ${interaction.commandName}`);
                return;
            }

            try {
                // ギルド専用チェック
                if (command.guildOnly && !interaction.guild) {
                    await interaction.reply({ 
                        content: '❌ このコマンドはサーバー内でのみ使用できます。', 
                        ephemeral: true
                    });
                    return;
                }

                // 権限チェック
                if (this.registry && command.permissionLevel) {
                    const hasPermission = await this.registry.checkPermission(
                        interaction, 
                        command.permissionLevel
                    );

                    if (!hasPermission) {
                        // カスタムイベント発火: 権限拒否
                        this.botClient.eventManager.emit(Event.PERMISSION_DENIED, {
                            commandName: interaction.commandName,
                            user: interaction.user,
                            guild: interaction.guild!,
                            requiredPermission: command.permissionLevel.toString(),
                        });

                        await interaction.reply({ 
                            content: `❌ このコマンドを実行する権限がありません。（必要権限: ${command.permissionLevel}）`, 
                            ephemeral: true
                        });
                        return;
                    }
                }

                // クールダウンチェック
                if (command.cooldown) {
                    const timeLeft = cooldownManager.check(
                        interaction.commandName,
                        interaction.user.id,
                        command.cooldown
                    );

                    if (timeLeft) {
                        // カスタムイベント発火: クールダウン
                        this.botClient.eventManager.emit(Event.COOLDOWN_HIT, {
                            commandName: interaction.commandName,
                            user: interaction.user,
                            remainingTime: timeLeft,
                        });

                        await interaction.reply({
                            content: `⏳ クールダウン中です。${timeLeft.toFixed(1)}秒後に再実行できます。`,
                            ephemeral: true
                        });
                        return;
                    }
                }

                Logger.command(interaction.commandName, interaction.user.id, interaction.guildId || undefined);
                
                // カスタムイベント発火: コマンド実行
                this.botClient.eventManager.emit(Event.COMMAND_EXECUTE, {
                    commandName: interaction.commandName,
                    user: interaction.user,
                    guild: interaction.guild || undefined,
                    interaction,
                });

                await command.execute(interaction);
            } catch (error) {
                Logger.error(`❌ コマンド実行エラー [/${interaction.commandName}]:`, error);
                
                // カスタムイベント発火: コマンドエラー
                this.botClient.eventManager.emit(Event.COMMAND_ERROR, {
                    commandName: interaction.commandName,
                    error: error as Error,
                    user: interaction.user,
                    guild: interaction.guild || undefined,
                });
                
                const errorMessage = 'コマンドの実行中にエラーが発生しました。';
                
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content: errorMessage, ephemeral: true }).catch(() => {});
                } else {
                    await interaction.reply({ content: errorMessage, ephemeral: true }).catch(() => {});
                }
            }
        });
    }

    /**
     * SelectMenu および Button インタラクションのハンドリング（ロールパネル）
     */
    private async handleInteraction(interaction: Interaction): Promise<void> {
        if (!interaction.isStringSelectMenu() && !interaction.isButton()) return;
        if (interaction.customId.startsWith('staff-ai-progress:')) {
            const { handleStaffAIProgressInteraction } = await import('../../commands/staff/subcommands/StaffAIProgressPanel.js');
            await handleStaffAIProgressInteraction(interaction);
            return;
        }
        if (interaction.customId.startsWith('rolepanel:')) {
            const { default: rolePanelCommand } = await import('../../commands/staff/subcommands/rolepanel.js');
            await rolePanelCommand.handleInteraction(interaction as StringSelectMenuInteraction | ButtonInteraction);
            return;
        }

        if (interaction.customId.startsWith('corefeature:')) {
            const { default: corePanelCommand } = await import('../../commands/staff/subcommands/corepanel.js');
            await corePanelCommand.handleInteraction(interaction as StringSelectMenuInteraction | ButtonInteraction);
            return;
        }

        if (interaction.isStringSelectMenu() && interaction.customId.startsWith('todo:view:')) {
            await handleTodoSelectInteraction(interaction as StringSelectMenuInteraction);
            return;
        }

        if (
            (interaction.isButton() || interaction.isStringSelectMenu()) &&
            interaction.customId.startsWith('xmedia:')
        ) {
            const { handleXMediaInteraction } = await import('../../commands/any/x-media.js');
            await handleXMediaInteraction(interaction as ButtonInteraction | StringSelectMenuInteraction);
            return;
        }
    }

    /**
     * エラーイベント
     */
    private registerErrorEvents(): void {
        this.botClient.client.on(Events.Error, (error) => {
            Logger.error('❌ Discord クライアントエラー:', error);
        });

        this.botClient.client.on(Events.Warn, (warning) => {
            Logger.warn('⚠️ Discord クライアント警告:', warning);
        });
    }

    /**
     * メッセージイベント（XP付与用）
     */
    private registerMessageEvents(): void {
        this.botClient.client.on(Events.MessageCreate, async (message) => {
            // Bot のメッセージは無視
            if (message.author.bot) return;
            
            // ギルド内のみ
            if (!message.guild) return;

            // Run moderation before feature rooms can consume/forward a message.
            try {
                if (await antiCheatManager.onMessage(message)) return;
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on messageCreate:', error);
            }

            if (message.reference?.messageId) {
                try {
                    const { routeStaffAIReply } = await import('../ai/StaffAIReplyIngress.js');
                    if(await routeStaffAIReply(message))return;
                } catch(error) {
                    Logger.debug('Failed to route Staff AI reply:',error);
                    return;
                }
            }
            const hasRichMedia = message.attachments.size > 0 || message.stickers.size > 0 || message.embeds.length > 0;
            if (!message.webhookId && (message.content.trim() || hasRichMedia)) {
                try {
                    const { recordGuildConversation } = await import('../ai/StaffAIMemory.js');
                    const imageUrls: string[] = [];
                    const attachmentNames: string[] = [];
                    for (const att of message.attachments.values()) {
                        const ct = (att.contentType || '').toLowerCase();
                        const name = att.name || '';
                        const isImg = ct.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(name);
                        if (isImg && att.url && imageUrls.length < 3) {
                            imageUrls.push(att.url);
                        } else if (name && attachmentNames.length < 4) {
                            attachmentNames.push(name.slice(0, 80));
                        }
                    }
                    const embedSummaries: string[] = [];
                    for (const emb of message.embeds) {
                        const parts = [emb.title, emb.description].filter(Boolean).map(v => String(v).replace(/\s+/g, ' ').trim());
                        if (parts.length && embedSummaries.length < 3) {
                            embedSummaries.push(parts.join(' - ').slice(0, 140));
                        }
                        if (imageUrls.length < 3) {
                            const embImg = emb.image?.url || emb.thumbnail?.url;
                            if (embImg && !imageUrls.includes(embImg)) imageUrls.push(embImg);
                        }
                    }
                    const stickers = [...message.stickers.values()].map(st => st.name).filter(Boolean).slice(0, 3);
                    let replyTo: { userId?: string; userHandle?: string; userName: string; snippet: string } | undefined;
                    const refId = message.reference?.messageId;
                    if (refId && 'messages' in message.channel) {
                        const refMsg = message.channel.messages.cache.get(refId);
                        if (refMsg) {
                            const refUser = refMsg.member?.displayName || refMsg.author?.globalName || refMsg.author?.username || '不明';
                            const refText = (refMsg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80)
                                || (refMsg.attachments.size > 0 ? '[添付ファイル]' : '');
                            if (refText) {
                                replyTo = {
                                    userId: refMsg.author?.id,
                                    userHandle: refMsg.author?.username,
                                    userName: refUser,
                                    snippet: refText,
                                };
                            }
                        }
                    }
                    await recordGuildConversation(message.guild.id, {
                        messageId: message.id,
                        userId: message.author.id,
                        userHandle: message.author.username,
                        userName: message.member?.displayName || message.author.globalName || message.author.username,
                        timestamp: message.createdTimestamp,
                        content: message.content,
                        channelId: message.channelId,
                        channelName: 'name' in message.channel ? message.channel.name ?? undefined : undefined,
                        ...(imageUrls.length ? { imageUrls } : {}),
                        ...(attachmentNames.length ? { attachmentNames } : {}),
                        ...(embedSummaries.length ? { embedSummaries } : {}),
                        ...(stickers.length ? { stickers } : {}),
                        ...(replyTo ? { replyTo } : {}),
                    });
                } catch (error) {
                    Logger.debug('Failed to record conversation memory:', error);
                }
            }

            try {
                const { coreFeatureManager } = await import('../corepanel/CoreFeatureManager.js');
                const handled = await coreFeatureManager.onMessage(message);
                if (handled) {
                    return;
                }
            } catch (error) {
                Logger.debug('Failed to handle core feature room on messageCreate:', error);
            }

            try {
                // Rank XP 処理
                const { rankManager } = await import('../ranking/RankManager.js');
                const member = message.member;
                if (member) {
                    const roleIds = Array.from(member.roles.cache.keys());
                    await rankManager.handleMessageXp(
                        message.guild.id,
                        message.author.id,
                        message.channel.id,
                        roleIds
                    );
                }
            } catch (error) {
                // XP付与エラーは無視（ログに記録のみ）
                Logger.debug('Failed to add message XP:', error);
            }
        });

        this.botClient.client.on(Events.MessageDelete, async (message) => {
            try {
                await antiCheatManager.onMessageDelete(message as any);
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on messageDelete:', error);
            }
        });

        this.botClient.client.on(Events.MessageBulkDelete, (messages) => {
            for (const message of messages.values()) {
                void antiCheatManager.onMessageDelete(message).catch(error => {
                    Logger.debug('Failed to handle AntiCheat on messageDeleteBulk:', error);
                });
            }
        });

        this.botClient.client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
            try {
                await antiCheatManager.onMessageUpdate(oldMessage as any, newMessage as any);
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on messageUpdate:', error);
            }
        });
    }

    /**
     * ボイスチャンネルイベント（XP付与用）
     */
    private registerVoiceEvents(): void {
        this.botClient.client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
            // Bot は無視
            if (newState.member?.user.bot) return;

            try {
                const { rankManager } = await import('../ranking/RankManager.js');

                // VC参加
                if (!oldState.channel && newState.channel) {
                    rankManager.vcJoin(newState.member!.id);
                }

                // VC退出
                if (oldState.channel && !newState.channel) {
                    await rankManager.vcLeave(oldState.guild.id, oldState.member!.id);
                }

                // VC移動（チャンネル変更）
                if (oldState.channel && newState.channel && oldState.channel.id !== newState.channel.id) {
                    // 退出扱いで計算してから再度参加
                    await rankManager.vcLeave(oldState.guild.id, oldState.member!.id);
                    rankManager.vcJoin(newState.member!.id);
                }
            } catch (error) {
                // XP付与エラーは無視（ログに記録のみ）
                Logger.debug('Failed to handle VC XP:', error);
            }
        });
    }

    private registerUserEvents(): void {
        this.botClient.client.on(Events.UserUpdate, async (oldUser, newUser) => {
            try {
                if (('partial' in oldUser && oldUser.partial) || ('partial' in newUser && newUser.partial)) {
                    return;
                }
                const { antiCheatManager } = await import('../anticheat/AntiCheatManager.js');
                await antiCheatManager.onUserAvatarUpdate(oldUser as any, newUser as any);
            } catch (error) {
                Logger.debug('Failed to handle AntiCheat on userUpdate:', error);
            }
        });
    }
}
