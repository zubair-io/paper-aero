# Makes PaperAero.xcodeproj again after a file is added or a setting changes: gem install xcodeproj && ruby generate.rb
require "xcodeproj"
require "fileutils"

Dir.chdir(__dir__)
FileUtils.rm_rf("PaperAero.xcodeproj")
project = Xcodeproj::Project.new("PaperAero.xcodeproj")
signing = project.main_group.new_file("Signing.xcconfig")
project.main_group.new_file("Info.plist")

def add(project, target, folder, pattern)
  group = project.main_group.new_group(folder, folder)
  files = Dir["#{folder}/#{pattern}"].sort.map { |path| group.new_file(File.basename(path)) }
  target.add_file_references(files) if pattern.end_with?(".swift")
  files
end

def configure(target, signing, settings)
  target.build_configurations.each do |configuration|
    configuration.base_configuration_reference = signing
    configuration.build_settings.merge!({
      "CODE_SIGN_STYLE" => "Automatic", "GENERATE_INFOPLIST_FILE" => "YES", "SWIFT_VERSION" => "6.0",
      "TARGETED_DEVICE_FAMILY" => "1,2", "MARKETING_VERSION" => "1.0", "CURRENT_PROJECT_VERSION" => "1",
    }.merge(settings))
  end
end

app = project.new_target(:application, "Paper Aero", :ios, "17.4")
gpui = app.new_shell_script_build_phase("GPUI Chat, if asked for")
gpui.shell_script = "./gpui.sh"
gpui.always_out_of_date = "1"
app.build_phases.move(gpui, 0)
add(project, app, "Sources", "*.swift")
add(project, app, "Fonts", "*.ttf").each { |font| app.resources_build_phase.add_file_reference(font) }
app.resources_build_phase.add_file_reference(project.main_group.new_file("Assets.xcassets"))
icon = project.main_group.new_file("AppIcon.icon")
icon.last_known_file_type = "folder.iconcomposer.icon"
app.resources_build_phase.add_file_reference(icon)
configure(app, signing, {
  "PRODUCT_BUNDLE_IDENTIFIER" => "aero.paper.app", "INFOPLIST_FILE" => "Info.plist",
  "ASSETCATALOG_COMPILER_APPICON_NAME" => "AppIcon",
  # Only with GPUI_CHAT = YES do these two lead to anything.
  "GPUI_FLAG_YES" => "GPUI", "SWIFT_ACTIVE_COMPILATION_CONDITIONS" => "$(inherited) $(GPUI_FLAG_$(GPUI_CHAT))",
  "GPUI_TARGET_iphoneos" => "aarch64-apple-ios", "GPUI_TARGET_iphonesimulator" => "aarch64-apple-ios-sim",
  "GPUI_LINK_YES" => "\"@$(SRCROOT)/../desktop/target/$(GPUI_TARGET_$(PLATFORM_NAME))/release/link\"",
  "OTHER_LDFLAGS" => "$(inherited) $(GPUI_LINK_$(GPUI_CHAT))",
  "INFOPLIST_KEY_CFBundleDisplayName" => "Paper Aero",
  "INFOPLIST_KEY_LSApplicationCategoryType" => "public.app-category.productivity",
  "INFOPLIST_KEY_ITSAppUsesNonExemptEncryption" => "NO",
  "INFOPLIST_KEY_NSCameraUsageDescription" => "To read the code on your computer, and to take a photo you want to send.",
  "INFOPLIST_KEY_NSMicrophoneUsageDescription" => "To talk to Paper Aero. What you say goes only to your own Paper Aero.",
  "INFOPLIST_KEY_NSLocalNetworkUsageDescription" => "To reach Paper Aero on your own computer.",
  "INFOPLIST_KEY_UIApplicationSceneManifest_Generation" => "YES",
  "INFOPLIST_KEY_UISupportedInterfaceOrientations_iPad" => "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight",
  "INFOPLIST_KEY_UISupportedInterfaceOrientations_iPhone" => "UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight",
})
app.build_configurations.each { |each| each.build_settings.delete("ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME") }

tests = project.new_target(:unit_test_bundle, "Tests", :ios, "17.4")
add(project, tests, "Tests", "*.swift")
tests.add_dependency(app)
configure(tests, signing, {
  "PRODUCT_BUNDLE_IDENTIFIER" => "aero.paper.app.tests",
  "BUNDLE_LOADER" => "$(TEST_HOST)", "TEST_HOST" => "$(BUILT_PRODUCTS_DIR)/Paper Aero.app/Paper Aero",
})

screens = project.new_target(:ui_test_bundle, "UITests", :ios, "17.4")
add(project, screens, "UITests", "*.swift")
screens.add_dependency(app)
configure(screens, signing, { "PRODUCT_BUNDLE_IDENTIFIER" => "aero.paper.app.uitests", "TEST_TARGET_NAME" => "Paper Aero" })

scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(app, tests)
scheme.add_test_target(screens)
scheme.save_as(project.path, "Paper Aero", true)
project.save
