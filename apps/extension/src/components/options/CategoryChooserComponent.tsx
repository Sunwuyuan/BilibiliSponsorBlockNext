import * as React from "react";

import * as CompileConfig from "../../../config.json";
import { Category } from "../../types";
import { CategorySkipOptionsComponent, DynamicSponsorHideOptionsComponent } from "./CategorySkipOptionsComponent";

export interface CategoryChooserProps {}

export interface CategoryChooserState {}

class CategoryChooserComponent extends React.Component<CategoryChooserProps, CategoryChooserState> {
    constructor(props: CategoryChooserProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        return (
            <div className="bsb-table-scroll">
                <table id="categoryChooserTable" className="categoryChooserTable bsb-clean-table">
                    <tbody>
                        <tr id={"CategoryOptionsRow"} className="categoryTableElement categoryTableHeader">
                            <th id={"CategoryOptionName"}>{chrome.i18n.getMessage("category")}</th>

                            <th className="categoryInlineDescription">
                                {chrome.i18n.getMessage("rules_categoryDescription")}
                            </th>

                            <th id={"CategorySkipOption"} className="skipOption">
                                {chrome.i18n.getMessage("skipOption")}
                            </th>

                            <th id={"CategoryColorOption"} className="colorOption">
                                {chrome.i18n.getMessage("seekBarColor")}
                            </th>

                            <th id={"CategoryPreviewColorOption"} className="previewColorOption">
                                {chrome.i18n.getMessage("previewColor")}
                            </th>
                        </tr>

                        {this.getCategorySkipOptions()}
                    </tbody>
                </table>
            </div>
        );
    }

    getCategorySkipOptions(): JSX.Element[] {
        const elements: JSX.Element[] = [];

        for (const category of CompileConfig.categoryList) {
            elements.push(<CategorySkipOptionsComponent category={category as Category} key={category} />);
        }

        return elements;
    }
}

class DynamicSponsorChooserComponent extends React.Component<CategoryChooserProps, CategoryChooserState> {
    constructor(props: CategoryChooserProps) {
        super(props);
        this.state = {};
    }

    render(): React.ReactElement {
        return (
            <div className="bsb-table-scroll">
                <table id="categoryChooserTable" className="categoryChooserTable bsb-clean-table">
                    <tbody>
                        <tr id={"CategoryOptionsRow"} className="categoryTableElement categoryTableHeader">
                            <th id={"CategoryOptionName"}>{chrome.i18n.getMessage("category")}</th>

                            <th className="categoryInlineDescription">
                                {chrome.i18n.getMessage("rules_categoryDescription")}
                            </th>

                            <th id={"CategoryHideOption"} className="HideOption">
                                {chrome.i18n.getMessage("skipOptionDynamicSponsor")}
                            </th>

                            <th id={"CategoryColorOption"} className="ColorOption">
                                {chrome.i18n.getMessage("colorDynamicSponsor")}
                            </th>
                        </tr>

                        {this.getCategorySkipOptions()}
                    </tbody>
                </table>
            </div>
        );
    }

    getCategorySkipOptions(): JSX.Element[] {
        const elements: JSX.Element[] = [];
        const list = ["dynamicSponsor_sponsor", "dynamicSponsor_forward_sponsor", "dynamicSponsor_suspicion_sponsor"];

        for (const category of list) {
            elements.push(<DynamicSponsorHideOptionsComponent category={category as Category} key={category} />);
        }

        return elements;
    }
}

export { CategoryChooserComponent, DynamicSponsorChooserComponent };
