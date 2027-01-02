import { HTMLAttributes } from "react"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"

import {
	DEFAULT_SUBAGENT_CONCURRENCY,
	DEFAULT_SUBAGENT_REQUEST_LIMIT,
	SUBAGENT_REQUEST_LIMITS,
	MAX_SUBAGENT_CONCURRENCY,
} from "@roo-code/types"
import type { Experiments, ImageGenerationProvider, ProviderSettings } from "@roo-code/types"

import { EXPERIMENT_IDS, experimentConfigsMap } from "@roo/experiments"

import { Button } from "@src/components/ui"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"
import { vscode } from "@src/utils/vscode"

import { SetExperimentEnabled } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"
import { ExperimentalFeature } from "./ExperimentalFeature"
import { ImageGenerationSettings } from "./ImageGenerationSettings"

type ExperimentalSettingsProps = HTMLAttributes<HTMLDivElement> & {
	subagentMaxConcurrency?: number
	subagentMaxRequests?: number
	subagentsReplaceSubtasks?: boolean
	onReplaceSubtasksChange?: (value: boolean) => void
	onRequestLimitChange?: (value: number) => void
	onConcurrencyChange?: (value: number) => void
	experiments: Experiments
	setExperimentEnabled: SetExperimentEnabled
	apiConfiguration: ProviderSettings
	setApiConfigurationField?: any
	imageGenerationProvider?: ImageGenerationProvider
	openRouterImageApiKey?: string
	openRouterImageGenerationSelectedModel?: string
	setImageGenerationProvider?: (provider: ImageGenerationProvider) => void
	setOpenRouterImageApiKey?: (apiKey: string) => void
	setImageGenerationSelectedModel?: (model: string) => void
}

export const ExperimentalSettings = ({
	subagentMaxConcurrency = DEFAULT_SUBAGENT_CONCURRENCY,
	subagentMaxRequests = DEFAULT_SUBAGENT_REQUEST_LIMIT,
	subagentsReplaceSubtasks = true,
	onReplaceSubtasksChange,
	onRequestLimitChange,
	onConcurrencyChange,
	experiments,
	setExperimentEnabled,
	apiConfiguration,
	setApiConfigurationField,
	imageGenerationProvider,
	openRouterImageApiKey,
	openRouterImageGenerationSelectedModel,
	setImageGenerationProvider,
	setOpenRouterImageApiKey,
	setImageGenerationSelectedModel,
	className,
	...props
}: ExperimentalSettingsProps) => {
	const { t } = useAppTranslation()

	return (
		<div className={cn("flex flex-col gap-2", className)} {...props}>
			<SectionHeader>{t("settings:sections.experimental")}</SectionHeader>

			<Section>
				{Object.entries(experimentConfigsMap)
					.filter(([key]) => key in EXPERIMENT_IDS)
					.filter(([, config]) => config.showInSettings !== false)
					.map((config) => {
						// Use the same translation key pattern as ExperimentalFeature
						const experimentKey = config[0]
						const label = t(`settings:experimental.${experimentKey}.name`)

						if (
							config[0] === "IMAGE_GENERATION" &&
							setImageGenerationProvider &&
							setOpenRouterImageApiKey &&
							setImageGenerationSelectedModel
						) {
							return (
								<SearchableSetting
									key={config[0]}
									settingId={`experimental-${config[0].toLowerCase()}`}
									section="experimental"
									label={label}>
									<ImageGenerationSettings
										enabled={experiments[EXPERIMENT_IDS.IMAGE_GENERATION] ?? false}
										onChange={(enabled) =>
											setExperimentEnabled(EXPERIMENT_IDS.IMAGE_GENERATION, enabled)
										}
										imageGenerationProvider={imageGenerationProvider}
										openRouterImageApiKey={openRouterImageApiKey}
										openRouterImageGenerationSelectedModel={openRouterImageGenerationSelectedModel}
										setImageGenerationProvider={setImageGenerationProvider}
										setOpenRouterImageApiKey={setOpenRouterImageApiKey}
										setImageGenerationSelectedModel={setImageGenerationSelectedModel}
									/>
								</SearchableSetting>
							)
						}
						return (
							<SearchableSetting
								key={config[0]}
								settingId={`experimental-${config[0].toLowerCase()}`}
								section="experimental"
								label={label}>
								<ExperimentalFeature
									experimentKey={config[0]}
									enabled={
										experiments[EXPERIMENT_IDS[config[0] as keyof typeof EXPERIMENT_IDS]] ??
										config[1].enabled
									}
									onChange={(enabled) =>
										setExperimentEnabled(
											EXPERIMENT_IDS[config[0] as keyof typeof EXPERIMENT_IDS],
											enabled,
										)
									}
								/>
								{experimentKey === "MEMORY" && (
									<div className="flex flex-wrap gap-2">
										{(["project", "general"] as const).map((scope) => (
											<Button
												key={scope}
												variant="secondary"
												onClick={() =>
													vscode.postMessage({ type: "openMemoryFile", text: scope })
												}>
												{t(`settings:experimental.MEMORY.${scope}`)}
											</Button>
										))}
									</div>
								)}
								{experimentKey === "SUBAGENTS" && experiments.subagents && (
									<>
										<label className="flex items-center justify-between gap-2">
											{t("settings:experimental.SUBAGENTS.limit")}
											<select
												className="bg-vscode-dropdown-background text-vscode-dropdown-foreground px-2 py-1"
												value={subagentMaxConcurrency}
												onChange={(event) => onConcurrencyChange?.(Number(event.target.value))}>
												{Array.from({ length: MAX_SUBAGENT_CONCURRENCY }, (_, i) => (
													<option key={i} value={i + 1}>
														{i + 1}
													</option>
												))}
											</select>
										</label>
										<label className="flex items-center justify-between gap-2">
											{t("settings:experimental.SUBAGENTS.requestLimit")}
											<select
												className="bg-vscode-dropdown-background text-vscode-dropdown-foreground px-2 py-1"
												value={subagentMaxRequests}
												onChange={(event) =>
													onRequestLimitChange?.(Number(event.target.value))
												}>
												{[...new Set([...SUBAGENT_REQUEST_LIMITS, subagentMaxRequests])]
													.sort((a, b) => a - b)
													.map((limit) => (
														<option key={limit} value={limit}>
															{limit || t("settings:experimental.SUBAGENTS.noLimit")}
														</option>
													))}
											</select>
										</label>
										<SearchableSetting
											settingId="experimental-subagents-replace-subtasks"
											section="experimental"
											label={t("settings:experimental.SUBAGENTS.replaceSubtasks")}>
											<VSCodeCheckbox
												checked={subagentsReplaceSubtasks}
												onChange={(event) =>
													onReplaceSubtasksChange?.(
														(event.target as HTMLInputElement).checked,
													)
												}>
												{t("settings:experimental.SUBAGENTS.replaceSubtasks")}
											</VSCodeCheckbox>
											<div className="text-vscode-descriptionForeground text-sm mt-1">
												{t("settings:experimental.SUBAGENTS.replaceSubtasksDescription")}
											</div>
										</SearchableSetting>
									</>
								)}
							</SearchableSetting>
						)
					})}
			</Section>
		</div>
	)
}
